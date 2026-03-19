// search_arch.js — THE EDITABLE FILE
const fs = require('node:fs');
const KNOBS = {
  dimensions: 768, framesEnabled: false, dedupeWindowSec: 1, maxSpanSec: 15, minOcrTextLen: 10,
};

async function buildSearchEmbeddings({ embedText, embedImage, apiKey, manifest, ocr, transcript }) {
  const dims = KNOBS.dimensions, model = 'gemini-embedding-2-preview', taskType = 'RETRIEVAL_DOCUMENT';
  const items = [];
  if (transcript && Array.isArray(transcript.items)) {
    let idx = 0;
    for (const chunk of transcript.items)
      for (const utt of (chunk.utterances || [])) {
        const text = String(utt.transcript || '').trim();
        if (!text) continue;
        items.push({ source: 'transcript', index: idx++, startSec: utt.startSec, endSec: utt.endSec,
          speaker: utt.speaker ?? null, text, vector: await embedText({ apiKey, text, model, taskType, dimensions: dims }) });
      }
  }
  if (ocr && Array.isArray(ocr.items))
    for (let i = 0; i < ocr.items.length; i++) {
      const text = String(ocr.items[i].text || '').trim();
      if (!text) continue;
      items.push({ source: 'ocr', index: i, atSec: ocr.items[i].atSec, framePath: ocr.items[i].framePath || null,
        text, vector: await embedText({ apiKey, text, model, taskType, dimensions: dims }) });
    }
  if (KNOBS.framesEnabled && manifest && Array.isArray(manifest.watchpoints))
    for (let i = 0; i < manifest.watchpoints.length; i++) {
      const wp = manifest.watchpoints[i];
      if (!wp.framePath || !fs.existsSync(wp.framePath)) continue;
      items.push({ source: 'frame', index: i, atSec: wp.atSec, framePath: wp.framePath,
        vector: await embedImage({ apiKey, imagePath: wp.framePath, model, taskType, dimensions: dims }) });
    }
  return items;
}

function rankAndMerge({ queryVec, embeddings, lexicalMatches, topK }) {
  const byKey = new Map();
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    const score = cosine(queryVec, item.vector);
    const at = item.atSec ?? item.startSec ?? 0;
    const key = `${item.source}:${at}`;
    const entry = { score, source: item.source, index: item.index, atSec: item.atSec ?? null,
      startSec: item.startSec ?? null, endSec: item.endSec ?? null, speaker: item.speaker ?? null,
      framePath: item.framePath ?? null, text: item.text ?? null };
    if (!byKey.has(key) || score > byKey.get(key).score) byKey.set(key, entry);
  }
  // Z-normalize scores within each source type for fair cross-source ranking
  const bySource = {};
  for (const [, item] of byKey) {
    (bySource[item.source] ??= []).push(item);
  }
  for (const items of Object.values(bySource)) {
    const scores = items.map(i => i.score);
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    const std = Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length) || 1;
    for (const item of items) item.score = (item.score - mean) / std;
  }
  // Apply lexical boost AFTER normalization for consistent scale impact
  for (const item of (lexicalMatches || [])) {
    const at = item.atSec ?? item.startSec ?? 0;
    const key = `${item.source}:${at}`;
    const existing = byKey.get(key);
    if (existing) existing.score += 1.0;
  }
  // Temporal coherence: boost items in regions where multiple items score well
  const all = Array.from(byKey.values());
  for (const a of all) { const at = a.atSec ?? a.startSec ?? 0;
    a.score += 0.02 * all.filter(b => b !== a && Math.abs(at - (b.atSec ?? b.startSec ?? 0)) < 6 && b.score > 0).length; }
  let results = all.sort((a, b) => b.score - a.score);
  if (KNOBS.dedupeWindowSec > 0) {
    const kept = [];
    for (const r of results) {
      const at = r.atSec ?? r.startSec ?? 0;
      if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec))
        kept.push(r);
    }
    results = kept;
  }
  // Set centered 4s spans for point-based results (descriptions, OCR, frames)
  for (const r of results) {
    if (r.atSec != null && r.startSec == null) {
      r.startSec = Math.max(0, r.atSec - 2);
      r.endSec = r.atSec + 2;
    }
  }
  // Cap long transcript spans
  for (const r of results)
    if (r.startSec != null && r.endSec != null && r.endSec - r.startSec > KNOBS.maxSpanSec)
      r.endSec = r.startSec + KNOBS.maxSpanSec;
  return results.slice(0, topK);
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; ma += a[i] * a[i]; mb += b[i] * b[i]; }
  const d = Math.sqrt(ma * mb);
  return d ? dot / d : 0;
}

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
