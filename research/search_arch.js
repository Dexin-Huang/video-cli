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

const _STOPS = new Set('the and that this with from have are was were for not they what been will when your like just also about into more some very then there here these those would could other than show where which does scene moment visual first after before during being'.split(' '));

function rankAndMerge({ queryVec, query, videoId, embeddings, lexicalMatches, topK }) {
  // --- Score embedding items ---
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
  // Z-normalize by source
  lib.zNormalizeScores(Array.from(byKey.values()));
  // Post-norm lexical boost
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0;
    const existing = byKey.get(`${lex.source}:${at}`);
    if (existing) existing.score += 1.0;
  }
  // --- IDF-weighted description search using query text ---
  const vid = videoId || _extractVideoId(embeddings);
  if (query && vid) {
    const terms = query.toLowerCase().split(/\W+/).filter(w => w.length > 3 && !_STOPS.has(w));
    if (terms.length > 0) {
      const desc = lib.loadDescriptions(vid);
      if (desc && desc.items) {
        // Compute IDF: how many descriptions contain each term
        const docFreq = {};
        for (const d of desc.items) {
          const dt = (d.description || '').toLowerCase();
          for (const t of terms) if (dt.includes(t) && !docFreq[t + ':' + d.atSec]) {
            docFreq[t] = (docFreq[t] || 0) + 1;
            docFreq[t + ':' + d.atSec] = true; // prevent double-counting
          }
        }
        const N = desc.items.length;
        for (const d of desc.items) {
          if (!d.description) continue;
          const dt = d.description.toLowerCase();
          let tfidfScore = 0;
          let hitCount = 0;
          for (const t of terms) {
            if (dt.includes(t)) {
              hitCount++;
              tfidfScore += Math.log(N / (docFreq[t] || 1)); // IDF weight
            }
          }
          if (hitCount >= 2 || (hitCount >= 1 && terms.length <= 2)) {
            const dk = `description:${d.atSec}`;
            if (!byKey.has(dk))
              byKey.set(dk, { score: 0.5 + tfidfScore * 0.3, source: 'description', atSec: d.atSec,
                startSec: null, endSec: null, text: d.description, speaker: null, framePath: null });
          }
        }
      }
    }
  }
  // Sort + same-source dedup
  let results = Array.from(byKey.values()).sort((a, b) => b.score - a.score);
  const kept = [];
  for (const r of results) {
    const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec && r.source === k.source))
      kept.push(r);
  }
  results = kept;
  // Centered 4s spans for point results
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
