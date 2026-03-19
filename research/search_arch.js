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

function rankAndMerge({ queryVec, query, videoId, embeddings, lexicalMatches, topK }) {
  // Score all embedding items
  const byKey = new Map();
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    const score = lib.cosine(queryVec, item.vector);
    const at = item.atSec ?? item.startSec ?? 0;
    const key = `${item.source}:${at}`;
    byKey.set(key, { score, source: item.source, index: item.index, atSec: item.atSec ?? null,
      startSec: item.startSec ?? null, endSec: item.endSec ?? null, speaker: item.speaker ?? null,
      framePath: item.framePath ?? null, text: item.text ?? null });
  }
  // Lexical boost
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0;
    const key = `${lex.source}:${at}`;
    const existing = byKey.get(key);
    if (existing) existing.score += 0.5;
    else byKey.set(key, { score: 0.5, source: lex.source, atSec: lex.atSec ?? null,
      startSec: lex.startSec ?? null, endSec: lex.endSec ?? null, speaker: lex.speaker ?? null,
      framePath: lex.framePath ?? null, text: lex.text ?? null });
  }
  // Z-normalize by source + post-norm lexical boost
  lib.zNormalizeScores(Array.from(byKey.values()));
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0;
    const existing = byKey.get(`${lex.source}:${at}`);
    if (existing) existing.score += 1.0;
  }
  // Sort + cross-source dedup
  let results = Array.from(byKey.values()).sort((a, b) => b.score - a.score);
  const kept = [];
  for (const r of results) {
    const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec))
      kept.push(r);
  }
  results = kept;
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

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
