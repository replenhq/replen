const K1 = 1.5;
const B = 0.75;

export type TermIndex = {
  postings: Map<string, Map<number, number>>;
  docLengths: Map<number, number>;
  avgDocLength: number;
  docCount: number;
};

export function buildTermIndex(docs: Array<{ chunkId: number; tokens: string[] }>): TermIndex {
  const postings = new Map<string, Map<number, number>>();
  const docLengths = new Map<number, number>();
  let totalLength = 0;

  for (const { chunkId, tokens } of docs) {
    docLengths.set(chunkId, tokens.length);
    totalLength += tokens.length;
    const freq = new Map<string, number>();
    for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
    for (const [term, f] of freq) {
      let chunkMap = postings.get(term);
      if (!chunkMap) {
        chunkMap = new Map();
        postings.set(term, chunkMap);
      }
      chunkMap.set(chunkId, f);
    }
  }

  return {
    postings,
    docLengths,
    avgDocLength: docs.length > 0 ? totalLength / docs.length : 0,
    docCount: docs.length,
  };
}

export function loadTermIndex(
  rows: Array<{ term: string; chunkId: number; freq: number }>,
  docLengthRows: Array<{ chunkId: number; docLength: number }>,
  totalTokens: number,
  docCount: number,
): TermIndex {
  const postings = new Map<string, Map<number, number>>();
  for (const r of rows) {
    let chunkMap = postings.get(r.term);
    if (!chunkMap) {
      chunkMap = new Map();
      postings.set(r.term, chunkMap);
    }
    chunkMap.set(r.chunkId, r.freq);
  }
  const docLengths = new Map<number, number>();
  for (const d of docLengthRows) docLengths.set(d.chunkId, d.docLength);
  return {
    postings,
    docLengths,
    avgDocLength: docCount > 0 ? totalTokens / docCount : 0,
    docCount,
  };
}

export type ScoredChunk = { chunkId: number; score: number };

export function scoreBM25(index: TermIndex, queryTokens: string[], topK: number): ScoredChunk[] {
  if (queryTokens.length === 0 || index.docCount === 0) return [];

  const seen = new Set<string>();
  const scores = new Map<number, number>();

  for (const term of queryTokens) {
    if (seen.has(term)) continue;
    seen.add(term);
    const postings = index.postings.get(term);
    if (!postings) continue;
    const df = postings.size;
    const idf = Math.log(((index.docCount - df + 0.5) / (df + 0.5)) + 1);

    for (const [chunkId, tf] of postings) {
      const dl = index.docLengths.get(chunkId) ?? 0;
      const denom = tf + K1 * (1 - B + (B * dl) / (index.avgDocLength || 1));
      const numer = tf * (K1 + 1);
      const contribution = idf * (numer / denom);
      scores.set(chunkId, (scores.get(chunkId) ?? 0) + contribution);
    }
  }

  const all = Array.from(scores, ([chunkId, score]) => ({ chunkId, score }));
  all.sort((a, b) => b.score - a.score);
  return all.slice(0, topK);
}
