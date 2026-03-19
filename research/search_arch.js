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
  // --- Stage 1: Cosine scoring + Z-norm + lexical boost ---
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

  // --- Stage 2: Classify query and expand candidates for visual/OCR queries ---
  let candidates = scored.slice(0, 10);
  if (query && videoId) {
    try {
      const qtype = await lib.classifyQuery(query);
      const desc = lib.loadDescriptions(videoId);
      if ((qtype === 'visual' || qtype === 'cross_modal') && desc && desc.items) {
        // For visual queries: ask LLM to find the best-matching description
        const descList = desc.items.map((d, i) =>
          `[${i}] @${d.atSec}s: ${(d.description || '').slice(0, 100)}`).join('\n');
        const pick = await lib.askFlashLite(
          `Which frame description best matches this video search query?\n\nQuery: "${query}"\n\nFrame descriptions:\n${descList}\n\nReturn ONLY the index number of the single best match.`,
          { maxTokens: 10 }
        );
        const idx = parseInt(pick.text);
        if (Number.isFinite(idx) && idx >= 0 && idx < desc.items.length) {
          const d = desc.items[idx];
          candidates.unshift({ source: 'description', atSec: d.atSec, text: d.description,
            startSec: null, endSec: null, score: 999, speaker: null, framePath: null });
        }
      } else if (qtype === 'ocr' && desc && desc.items) {
        // For OCR queries: search descriptions that mention on-screen text
        const descList = desc.items.filter(d => d.description && d.description.length > 20)
          .map((d, i) => `[${i}] @${d.atSec}s: ${(d.description || '').slice(0, 100)}`).join('\n');
        const pick = await lib.askFlashLite(
          `Which frame description shows the on-screen text relevant to this query?\n\nQuery: "${query}"\n\nFrame descriptions:\n${descList}\n\nReturn ONLY the index number.`,
          { maxTokens: 10 }
        );
        const idx = parseInt(pick.text);
        const filtered = desc.items.filter(d => d.description && d.description.length > 20);
        if (Number.isFinite(idx) && idx >= 0 && idx < filtered.length) {
          const d = filtered[idx];
          candidates.unshift({ source: 'description', atSec: d.atSec, text: d.description,
            startSec: null, endSec: null, score: 999, speaker: null, framePath: null });
        }
      }
    } catch {}
  }

  // --- Stage 3: LLM rerank final candidates ---
  if (query) {
    try { candidates = await lib.rerankResults(query, candidates); } catch {}
  }

  // --- Stage 4: Cross-source dedup ---
  const kept = [];
  for (const r of candidates) {
    const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec))
      kept.push(r);
  }

  // --- Stage 5: Span construction ---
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
