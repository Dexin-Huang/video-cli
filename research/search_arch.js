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

async function rankAndMerge({ queryVec, query, videoId, embeddings, lexicalMatches, topK }) {
  // --- Phase 1: Score all embeddings via cosine similarity ---
  const scored = [];
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    scored.push({ ...item, score: lib.cosine(queryVec, item.vector) });
  }
  // Z-normalize by source for fair cross-source ranking
  lib.zNormalizeScores(scored);
  // Post-norm lexical boost
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0;
    const match = scored.find(s => s.source === lex.source && Math.abs((s.atSec ?? s.startSec ?? 0) - at) < 0.5);
    if (match) match.score += 1.0;
  }
  scored.sort((a, b) => b.score - a.score);

  // --- Phase 2: Gather description candidates near top results ---
  const desc = videoId ? lib.loadDescriptions(videoId) : null;
  const candidates = scored.slice(0, 10).map(s => ({ ...s })); // top 10 embeddings
  if (desc && desc.items) {
    const topTimes = candidates.slice(0, 5).map(c => c.atSec ?? c.startSec ?? 0);
    const added = new Set();
    for (const t of topTimes) {
      for (const d of desc.items) {
        if (Math.abs(d.atSec - t) <= 5 && !added.has(d.atSec) && d.description) {
          added.add(d.atSec);
          candidates.push({ source: 'description', atSec: d.atSec, text: d.description,
            startSec: null, endSec: null, score: 0 });
        }
      }
    }
  }

  // --- Phase 3: LLM rerank — let Flash-Lite pick the best results ---
  let results;
  if (query && candidates.length > 0) {
    try {
      results = await lib.rerankResults(query, candidates);
    } catch { results = candidates; }
  } else {
    results = candidates;
  }

  // --- Phase 4: Cross-source dedup ---
  const kept = [];
  for (const r of results) {
    const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec))
      kept.push(r);
  }
  results = kept;

  // --- Phase 5: Span construction ---
  for (const r of results) {
    if (r.atSec != null && r.startSec == null) {
      r.startSec = Math.max(0, r.atSec - 2);
      r.endSec = r.atSec + 2;
    }
    if (r.startSec != null && r.endSec != null && r.endSec - r.startSec > KNOBS.maxSpanSec)
      r.endSec = r.startSec + KNOBS.maxSpanSec;
  }
  return results.slice(0, topK);
}

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
