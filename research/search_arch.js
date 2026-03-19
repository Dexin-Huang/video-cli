// search_arch.js — THE EDITABLE FILE
const lib = require('./lib.js');
const KNOBS = { dimensions: 768, framesEnabled: true, dedupeWindowSec: 1, maxSpanSec: 15, minOcrTextLen: 10 };

async function buildSearchEmbeddings({ embedText, embedImage, apiKey, manifest, ocr, transcript }) {
  const dims = KNOBS.dimensions, model = 'gemini-embedding-2-preview', taskType = 'RETRIEVAL_DOCUMENT';
  const items = [];
  if (transcript?.items) {
    let idx = 0;
    for (const chunk of transcript.items)
      for (const utt of (chunk.utterances || [])) {
        const text = String(utt.transcript || '').trim();
        if (text) items.push({ source: 'transcript', index: idx++, startSec: utt.startSec, endSec: utt.endSec,
          speaker: utt.speaker ?? null, text, vector: await embedText({ apiKey, text, model, taskType, dimensions: dims }) });
      }
  }
  if (ocr?.items)
    for (let i = 0; i < ocr.items.length; i++) {
      const text = String(ocr.items[i].text || '').trim();
      if (text) items.push({ source: 'ocr', index: i, atSec: ocr.items[i].atSec, framePath: ocr.items[i].framePath || null,
        text, vector: await embedText({ apiKey, text, model, taskType, dimensions: dims }) });
    }
  if (KNOBS.framesEnabled && manifest?.watchpoints)
    for (let i = 0; i < manifest.watchpoints.length; i++) {
      const wp = manifest.watchpoints[i];
      if (wp.framePath && require('node:fs').existsSync(wp.framePath))
        items.push({ source: 'frame', index: i, atSec: wp.atSec, framePath: wp.framePath,
          vector: await embedImage({ apiKey, imagePath: wp.framePath, model, taskType, dimensions: dims }) });
    }
  return items;
}

const _STOPS = new Set('the and that this with from have are was were for not they what been will when your like just also about into more some very then there here these those would could other than show where which does scene moment visual first after before during being make made'.split(' '));
function _stem(w) { return w.length > 5 ? w.slice(0, 4) : w; } // crude prefix stem
function _vid(embs) { for (const e of embs) if (e.framePath) { const m = e.framePath.match(/videos[/\\]([^/\\]+)/); if (m) return m[1]; } return null; }

function rankAndMerge({ queryVec, query, videoId, embeddings, lexicalMatches, topK }) {
  const byKey = new Map();
  // 1. Cosine scoring of sparse embeddings
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    const at = item.atSec ?? item.startSec ?? 0;
    byKey.set(`${item.source}:${at}`, { score: lib.cosine(queryVec, item.vector), source: item.source,
      index: item.index, atSec: item.atSec ?? null, startSec: item.startSec ?? null, endSec: item.endSec ?? null,
      speaker: item.speaker ?? null, framePath: item.framePath ?? null, text: item.text ?? null });
  }
  // 2. Lexical boost + Z-normalize + post-norm boost
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0, key = `${lex.source}:${at}`;
    const ex = byKey.get(key);
    if (ex) ex.score += 0.5;
    else byKey.set(key, { score: 0.5, source: lex.source, atSec: lex.atSec ?? null,
      startSec: lex.startSec ?? null, endSec: lex.endSec ?? null,
      speaker: lex.speaker ?? null, framePath: lex.framePath ?? null, text: lex.text ?? null });
  }
  lib.zNormalizeScores(Array.from(byKey.values()));
  for (const lex of (lexicalMatches || [])) {
    const ex = byKey.get(`${lex.source}:${lex.atSec ?? lex.startSec ?? 0}`);
    if (ex) ex.score += 1.0;
  }
  // 3. IDF-weighted description search with prefix stemming + visual boost
  const vid = videoId || _vid(embeddings);
  const q = (query || '').toLowerCase();
  if (query && vid) {
    const terms = q.split(/\W+/).filter(w => w.length > 3 && !_STOPS.has(w));
    const stems = terms.map(_stem);
    if (stems.length > 0) {
      const desc = lib.loadDescriptions(vid);
      if (desc?.items) {
        const df = {};
        for (const d of desc.items) { const dt = (d.description || '').toLowerCase();
          for (let i = 0; i < stems.length; i++) if (dt.includes(stems[i])) df[terms[i]] = (df[terms[i]] || 0) + 1; }
        const N = desc.items.length;
        for (const d of desc.items) {
          if (!d.description) continue;
          const dt = d.description.toLowerCase();
          let idf = 0, hits = 0;
          for (let i = 0; i < stems.length; i++) if (dt.includes(stems[i])) { hits++; idf += Math.log(N / (df[terms[i]] || 1)); }
          if (hits >= 2 || (hits >= 1 && terms.length <= 2)) {
            const dk = `description:${d.atSec}`;
            const isVisual = /\b(show|scene|visual|graphic|display|image|diagram|wearing|appear|look)\b/.test(q);
            if (!byKey.has(dk)) byKey.set(dk, { score: (isVisual ? 0.8 : 0.5) + idf * 0.3, source: 'description', atSec: d.atSec,
              startSec: null, endSec: null, text: d.description, speaker: null, framePath: null });
          }
        }
      }
    }
  }
  // 4. Sort + cross-source dedup
  let results = Array.from(byKey.values()).sort((a, b) => b.score - a.score);
  const kept = [];
  for (const r of results) {
    const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec && r.source === k.source))
      kept.push(r);
  }
  // 5. Span construction: centered 4s for point results, cap long transcript spans
  for (const r of kept) {
    if (r.atSec != null && r.startSec == null) { r.startSec = Math.max(0, r.atSec - 2); r.endSec = r.atSec + 2; }
    if (r.startSec != null && r.endSec != null && r.endSec - r.startSec > KNOBS.maxSpanSec) r.endSec = r.startSec + KNOBS.maxSpanSec;
  }
  return kept.slice(0, topK);
}

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
