// search_arch.js — THE EDITABLE FILE
const lib = require('./lib.js');
const KNOBS = {
  dimensions: 768, framesEnabled: true, dedupeWindowSec: 1, maxSpanSec: 15, minOcrTextLen: 10,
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
      if (!wp.framePath || !require('node:fs').existsSync(wp.framePath)) continue;
      items.push({ source: 'frame', index: i, atSec: wp.atSec, framePath: wp.framePath,
        vector: await embedImage({ apiKey, imagePath: wp.framePath, model, taskType, dimensions: dims }) });
    }
  return items;
}

function rankAndMerge({ queryVec, embeddings, lexicalMatches, topK }) {
  // Score embeddings
  const byKey = new Map();
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    const score = lib.cosine(queryVec, item.vector);
    const at = item.atSec ?? item.startSec ?? 0;
    const key = `${item.source}:${at}`;
    const entry = { score, source: item.source, index: item.index, atSec: item.atSec ?? null,
      startSec: item.startSec ?? null, endSec: item.endSec ?? null, speaker: item.speaker ?? null,
      framePath: item.framePath ?? null, text: item.text ?? null };
    if (!byKey.has(key) || score > byKey.get(key).score) byKey.set(key, entry);
  }
  // Z-normalize by source
  lib.zNormalizeScores(Array.from(byKey.values()));
  // Post-norm lexical boost
  for (const item of (lexicalMatches || [])) {
    const at = item.atSec ?? item.startSec ?? 0;
    const existing = byKey.get(`${item.source}:${at}`);
    if (existing) existing.score += 1.0;
  }
  // Proxy-query description search: use top embedding's text to find matching descriptions
  const videoId = _extractVideoId(embeddings);
  if (videoId) {
    const sorted = Array.from(byKey.values()).sort((a, b) => b.score - a.score);
    // Extract key terms from top-3 text results as query proxy
    const stops = new Set(['the','and','that','this','with','from','have','are','was','were','for','not','they','what','been','will','when','your','like','just','also','about','into','more','some','very','then','there','here','these','those','would','could','other','than']);
    const terms = new Set();
    for (const r of sorted.slice(0, 3)) {
      if (!r.text) continue;
      for (const w of r.text.toLowerCase().split(/\W+/))
        if (w.length > 3 && !stops.has(w)) terms.add(w);
    }
    if (terms.size > 0) {
      const desc = lib.loadDescriptions(videoId);
      if (desc && desc.items) {
        const termArr = [...terms];
        for (const d of desc.items) {
          const dt = (d.description || '').toLowerCase();
          const hits = termArr.filter(t => dt.includes(t)).length;
          if (hits >= 2) { // require 2+ matching terms
            const dk = `description:${d.atSec}`;
            if (!byKey.has(dk))
              byKey.set(dk, { score: sorted[0].score * 0.6, source: 'description', atSec: d.atSec,
                startSec: null, endSec: null, text: d.description, speaker: null, framePath: null });
          }
        }
      }
    }
  }
  // Sort + cross-source dedup
  let results = Array.from(byKey.values()).sort((a, b) => b.score - a.score);
  if (KNOBS.dedupeWindowSec > 0) {
    const kept = [];
    for (const r of results) {
      const at = r.atSec ?? r.startSec ?? 0;
      if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec))
        kept.push(r);
    }
    results = kept;
  }
  // Centered 4s spans for point-based results
  for (const r of results) {
    if (r.atSec != null && r.startSec == null) {
      r.startSec = Math.max(0, r.atSec - 2);
      r.endSec = r.atSec + 2;
    }
  }
  // Cap long spans
  for (const r of results)
    if (r.startSec != null && r.endSec != null && r.endSec - r.startSec > KNOBS.maxSpanSec)
      r.endSec = r.startSec + KNOBS.maxSpanSec;
  return results.slice(0, topK);
}

function _extractVideoId(embeddings) {
  for (const item of embeddings)
    if (item.framePath) { const m = item.framePath.match(/videos[/\\]([^/\\]+)/); if (m) return m[1]; }
  return null;
}

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
