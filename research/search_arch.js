// search_arch.js — THE EDITABLE FILE
const lib = require('./lib.js');
const KNOBS = { dimensions: 768, framesEnabled: true, dedupeWindowSec: 1, maxSpanSec: 15, minOcrTextLen: 10 };
const _S = new Set('the and that this with from have are was were for not they what been will when your like just also about into more some very then there here these those would could other than show where which does scene moment visual first after before during being make made'.split(' '));
const _st = w => w.length > 5 ? w.slice(0, 4) : w;

async function buildSearchEmbeddings({ embedText, embedImage, apiKey, manifest, ocr, transcript }) {
  const d = KNOBS.dimensions, m = 'gemini-embedding-2-preview', t = 'RETRIEVAL_DOCUMENT', items = [];
  if (transcript?.items) { let i = 0; for (const c of transcript.items) for (const u of (c.utterances || [])) {
    const x = String(u.transcript || '').trim(); if (x) items.push({ source: 'transcript', index: i++, startSec: u.startSec, endSec: u.endSec, speaker: u.speaker ?? null, text: x, vector: await embedText({ apiKey, text: x, model: m, taskType: t, dimensions: d }) }); } }
  if (ocr?.items) for (let i = 0; i < ocr.items.length; i++) { const x = String(ocr.items[i].text || '').trim();
    if (x) items.push({ source: 'ocr', index: i, atSec: ocr.items[i].atSec, framePath: ocr.items[i].framePath || null, text: x, vector: await embedText({ apiKey, text: x, model: m, taskType: t, dimensions: d }) }); }
  if (KNOBS.framesEnabled && manifest?.watchpoints) for (let i = 0; i < manifest.watchpoints.length; i++) { const w = manifest.watchpoints[i];
    if (w.framePath && require('node:fs').existsSync(w.framePath)) items.push({ source: 'frame', index: i, atSec: w.atSec, framePath: w.framePath, vector: await embedImage({ apiKey, imagePath: w.framePath, model: m, taskType: t, dimensions: d }) }); }
  return items;
}

async function rankAndMerge({ queryVec, query, videoId, embeddings, lexicalMatches, topK }) {
  const byKey = new Map(), q = (query || '').toLowerCase();
  const terms = q.split(/\W+/).filter(w => w.length > 3 && !_S.has(w)), stems = terms.map(_st);
  // 1. Cosine scoring + stem-aware boost
  for (const item of embeddings) {
    if (item.source === 'ocr' && item.text && item.text.length < KNOBS.minOcrTextLen) continue;
    const score = lib.cosine(queryVec, item.vector);
    const at = item.atSec ?? item.startSec ?? 0;
    byKey.set(`${item.source}:${at}`, { score, source: item.source, index: item.index, atSec: item.atSec ?? null,
      startSec: item.startSec ?? null, endSec: item.endSec ?? null, speaker: item.speaker ?? null,
      framePath: item.framePath ?? null, text: item.text ?? null });
  }
  // 2. Lexical boost + Z-normalize + post-norm boost
  for (const lex of (lexicalMatches || [])) {
    const at = lex.atSec ?? lex.startSec ?? 0, key = `${lex.source}:${at}`, ex = byKey.get(key);
    if (ex) ex.score += 0.5; else byKey.set(key, { score: 0.5, source: lex.source, atSec: lex.atSec ?? null,
      startSec: lex.startSec ?? null, endSec: lex.endSec ?? null, speaker: lex.speaker ?? null, framePath: lex.framePath ?? null, text: lex.text ?? null });
  }
  lib.zNormalizeScores(Array.from(byKey.values()));
  for (const lex of (lexicalMatches || [])) { const ex = byKey.get(`${lex.source}:${lex.atSec ?? lex.startSec ?? 0}`); if (ex) ex.score += 1.0; }
  // 3. IDF-weighted description search with stem matching + visual boost
  const vid = videoId || (embeddings.find(e => e.framePath)?.framePath?.match(/videos[/\\]([^/\\]+)/)?.[1]);
  if (stems.length > 0 && vid) {
    const desc = lib.loadDescriptions(vid);
    if (desc?.items) {
      const df = {}; for (const d of desc.items) { const dt = (d.description || '').toLowerCase();
        for (let i = 0; i < stems.length; i++) if (dt.includes(stems[i])) df[terms[i]] = (df[terms[i]] || 0) + 1; }
      const N = desc.items.length, isVis = /\b(show|scene|visual|graphic|display|image|diagram|wearing|appear|look)\b/.test(q);
      for (const d of desc.items) { if (!d.description) continue; const dt = d.description.toLowerCase();
        let idf = 0, h = 0; for (let i = 0; i < stems.length; i++) if (dt.includes(stems[i])) { h++; idf += Math.log(N / (df[terms[i]] || 1)); }
        if (h >= 2 || (h >= 1 && terms.length <= 2)) { const dk = `description:${d.atSec}`;
          if (!byKey.has(dk)) byKey.set(dk, { score: (isVis ? 0.8 : 0.5) + idf * 0.3, source: 'description', atSec: d.atSec,
            startSec: null, endSec: null, text: d.description, speaker: null, framePath: null }); } }
    }
  }
  // Cross-source agreement: boost descriptions confirmed by nearby lexical matches
  for (const lex of (lexicalMatches || [])) { const lt = lex.atSec ?? lex.startSec ?? 0;
    for (const [, d] of byKey) if (d.source === 'description' && Math.abs((d.atSec ?? 0) - lt) < 5) d.score += 0.3; }
  // 4. Sort + selective LLM rerank when channels disagree
  let allItems = Array.from(byKey.values()).sort((a, b) => b.score - a.score);
  if (query) { const topE = allItems.find(r => r.source !== 'description'), topD = allItems.find(r => r.source === 'description');
    if (topE && topD && Math.abs((topE.atSec ?? topE.startSec ?? 0) - (topD.atSec ?? 0)) > 10) {
      try { lib.resetQueryCallCount(); allItems = await lib.rerankResults(query, allItems); } catch {} } }
  // Same-source dedup + span construction
  let results = allItems;
  const kept = []; for (const r of results) { const at = r.atSec ?? r.startSec ?? 0;
    if (!kept.some(k => Math.abs(at - (k.atSec ?? k.startSec ?? 0)) < KNOBS.dedupeWindowSec)) kept.push(r); }
  for (const r of kept) {
    if (r.atSec != null && r.startSec == null) { r.startSec = Math.max(0, r.atSec - 2); r.endSec = r.atSec + 2; }
    if (r.startSec != null && r.endSec != null && r.endSec - r.startSec > KNOBS.maxSpanSec) r.endSec = r.startSec + KNOBS.maxSpanSec;
  }
  return kept.slice(0, topK);
}

module.exports = { KNOBS, buildSearchEmbeddings, rankAndMerge };
