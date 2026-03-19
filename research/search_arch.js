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

const _STOPS = new Set('the and that this with from have are was were for not they what been will when your like just also about into more some very then there here these those would could other than show where which does scene moment visual'.split(' '));

async function rankAndMerge({ queryVec, query, videoId, embeddings, lexicalMatches, topK }) {
  // --- Cosine scoring + Z-norm + lexical boost ---
  const scored = [];
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    scored.push({ ...item, score: lib.cosine(queryVec, item.vector) });
  }
  lib.zNormalizeScores(scored);
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0;
    const match = scored.find(s => s.source === lex.source && Math.abs((s.atSec ?? s.startSec ?? 0) - at) < 0.5);
    if (match) match.score += 1.0;
  }
  scored.sort((a, b) => b.score - a.score);

  // --- Keyword search descriptions using query text ---
  const candidates = scored.slice(0, 10);
  if (query && videoId) {
    const terms = query.toLowerCase().split(/\W+/).filter(w => w.length > 3 && !_STOPS.has(w));
    if (terms.length > 0) {
      const desc = lib.loadDescriptions(videoId);
      if (desc && desc.items) {
        const added = new Set();
        for (const d of desc.items) {
          if (!d.description || added.has(d.atSec)) continue;
          const dt = d.description.toLowerCase();
          const hits = terms.filter(t => dt.includes(t)).length;
          if (hits >= 2 || (hits >= 1 && terms.length <= 2)) {
            added.add(d.atSec);
            candidates.push({ source: 'description', atSec: d.atSec, text: d.description,
              startSec: null, endSec: null, score: hits / terms.length, speaker: null, framePath: null });
          }
        }
      }
    }
  }

  // --- LLM rerank combined candidates ---
  if (query && candidates.length > 5) {
    try { candidates.splice(0, candidates.length, ...(await lib.rerankResults(query, candidates))); } catch {}
  }

  // --- Cross-source dedup ---
  const kept = [];
  for (const r of candidates) {
    const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec))
      kept.push(r);
  }

  // --- Span construction ---
  for (const r of kept) {
    if (r.atSec != null && r.startSec == null) {
      r.startSec = Math.max(0, r.atSec - 2);
      r.endSec = r.atSec + 2;
    }
    if (r.startSec != null && r.endSec != null && r.endSec - r.startSec > KNOBS.maxSpanSec)
      r.endSec = r.startSec + KNOBS.maxSpanSec;
  }
  return kept.slice(0, topK);
}

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
