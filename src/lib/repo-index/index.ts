import { readFile } from "node:fs/promises";
import { db, schema } from "@/db/client";
import { and, eq, inArray, sql } from "drizzle-orm";

import { walkRepo, type WalkOpts } from "./walker";
import { chunkFile, detectLanguage } from "./chunker";
import { tokenize } from "./tokens";
import { buildTermIndex, loadTermIndex, scoreBM25, type TermIndex } from "./bm25";

export const INDEX_VERSION = "v1.0";

export type SearchHit = {
  chunkId: number;
  filePath: string;
  startLine: number;
  endLine: number;
  language: string | null;
  content: string;
  score: number;
};

export async function buildIndex(
  repoId: number,
  path: string,
  opts: { readmeSha?: string | null; walkOpts?: WalkOpts } = {},
): Promise<{ indexId: number; chunkCount: number; byteCount: number; totalTokens: number }> {
  type StagedChunk = {
    filePath: string;
    startLine: number;
    endLine: number;
    language: string | null;
    content: string;
    tokens: string[];
  };
  const staged: StagedChunk[] = [];
  let byteCount = 0;
  for await (const file of walkRepo(path, opts.walkOpts)) {
    let source: string;
    try {
      source = await readFile(file.absolutePath, "utf8");
    } catch {
      continue;
    }
    byteCount += Buffer.byteLength(source, "utf8");
    const language = detectLanguage(file.extension);
    const chunks = chunkFile(file.relativePath, source, language);
    for (const c of chunks) {
      staged.push({
        filePath: c.filePath,
        startLine: c.startLine,
        endLine: c.endLine,
        language: c.language,
        content: c.content,
        tokens: tokenize(c.content),
      });
    }
  }

  await db
    .delete(schema.repoIndexes)
    .where(and(eq(schema.repoIndexes.repoId, repoId), eq(schema.repoIndexes.indexVersion, INDEX_VERSION)));

  const totalTokens = staged.reduce((acc, s) => acc + s.tokens.length, 0);

  const indexRow = await db
    .insert(schema.repoIndexes)
    .values({
      repoId,
      readmeSha: opts.readmeSha ?? null,
      builtAt: new Date(),
      chunkCount: staged.length,
      byteCount,
      indexVersion: INDEX_VERSION,
      totalTokens,
    })
    .returning()
    .get();
  if (!indexRow) throw new Error("failed to insert repo_indexes row");
  const indexId = indexRow.id;

  if (staged.length === 0) {
    return { indexId, chunkCount: 0, byteCount, totalTokens: 0 };
  }

  const termRows: { indexId: number; term: string; chunkId: number; freq: number }[] = [];
  for (const s of staged) {
    const inserted = await db
      .insert(schema.repoChunks)
      .values({
        indexId,
        filePath: s.filePath,
        startLine: s.startLine,
        endLine: s.endLine,
        language: s.language,
        content: s.content,
        docLength: s.tokens.length,
      })
      .returning({ id: schema.repoChunks.id })
      .get();
    if (!inserted) continue;
    const chunkId = inserted.id;
    const termFreq = new Map<string, number>();
    for (const t of s.tokens) termFreq.set(t, (termFreq.get(t) ?? 0) + 1);
    for (const [term, freq] of termFreq) {
      termRows.push({ indexId, term, chunkId, freq });
    }
  }

  const BATCH = 250;
  for (let i = 0; i < termRows.length; i += BATCH) {
    await db.insert(schema.repoChunkTerms).values(termRows.slice(i, i + BATCH));
  }

  return { indexId, chunkCount: staged.length, byteCount, totalTokens };
}

export async function findFreshIndex(
  repoId: number,
  currentReadmeSha?: string | null,
): Promise<{ indexId: number; readmeSha: string | null; builtAt: Date } | null> {
  const row = await db
    .select()
    .from(schema.repoIndexes)
    .where(and(eq(schema.repoIndexes.repoId, repoId), eq(schema.repoIndexes.indexVersion, INDEX_VERSION)))
    .get();
  if (!row) return null;
  if (currentReadmeSha != null && row.readmeSha !== currentReadmeSha) return null;
  return { indexId: row.id, readmeSha: row.readmeSha, builtAt: row.builtAt };
}

export async function loadIndex(indexId: number): Promise<TermIndex> {
  const indexRow = await db
    .select({ totalTokens: schema.repoIndexes.totalTokens, chunkCount: schema.repoIndexes.chunkCount })
    .from(schema.repoIndexes)
    .where(eq(schema.repoIndexes.id, indexId))
    .get();
  if (!indexRow) throw new Error(`indexId ${indexId} not found`);

  const docLengthRows = await db
    .select({ chunkId: schema.repoChunks.id, docLength: schema.repoChunks.docLength })
    .from(schema.repoChunks)
    .where(eq(schema.repoChunks.indexId, indexId));

  const termRows = await db
    .select({
      term: schema.repoChunkTerms.term,
      chunkId: schema.repoChunkTerms.chunkId,
      freq: schema.repoChunkTerms.freq,
    })
    .from(schema.repoChunkTerms)
    .where(eq(schema.repoChunkTerms.indexId, indexId));

  return loadTermIndex(termRows, docLengthRows, indexRow.totalTokens, indexRow.chunkCount);
}

export async function searchIndex(
  indexId: number,
  query: string,
  topK: number = 10,
): Promise<SearchHit[]> {
  const index = await loadIndex(indexId);
  return searchLoadedIndex(index, query, topK);
}

export async function searchLoadedIndex(
  index: TermIndex,
  query: string,
  topK: number = 10,
): Promise<SearchHit[]> {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];

  const scored = scoreBM25(index, queryTokens, topK * 3);
  if (scored.length === 0) return [];

  const chunkRows = await db
    .select()
    .from(schema.repoChunks)
    .where(inArray(schema.repoChunks.id, scored.map((s) => s.chunkId)));
  const byId = new Map<number, typeof chunkRows[number]>();
  for (const c of chunkRows) byId.set(c.id, c);

  const fileHitCount = new Map<string, number>();
  for (const s of scored) {
    const path = byId.get(s.chunkId)?.filePath;
    if (path) fileHitCount.set(path, (fileHitCount.get(path) ?? 0) + 1);
  }

  const penalisedPathPattern = /(^|\/)(test|tests|__tests__|spec|examples|example|vendor|third_party|node_modules|fixtures|docs)(\/|$)/;

  const queryTokensLowerSet = new Set(queryTokens);
  const exactWordRe = new RegExp(`\\b(${queryTokens.map(escapeRe).join("|")})\\b`, "i");

  const reranked: SearchHit[] = [];
  for (const s of scored) {
    const c = byId.get(s.chunkId);
    if (!c) continue;
    let score = s.score;
    const hits = fileHitCount.get(c.filePath) ?? 1;
    if (hits > 1) score *= 1 + Math.min(0.4, 0.1 * (hits - 1));
    if (penalisedPathPattern.test(c.filePath)) score *= 0.8;
    if (queryTokensLowerSet.size > 0 && exactWordRe.test(c.content)) score *= 1.25;
    reranked.push({
      chunkId: c.id,
      filePath: c.filePath,
      startLine: c.startLine,
      endLine: c.endLine,
      language: c.language,
      content: c.content,
      score,
    });
  }

  reranked.sort((a, b) => b.score - a.score);
  return reranked.slice(0, topK);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function deleteIndex(indexId: number): Promise<void> {
  await db.delete(schema.repoIndexes).where(eq(schema.repoIndexes.id, indexId));
}

export async function indexStorageBytes(repoId: number): Promise<number> {
  const row = await db
    .select({ s: sql<number>`COALESCE(SUM(${schema.repoIndexes.byteCount}), 0)` })
    .from(schema.repoIndexes)
    .where(eq(schema.repoIndexes.repoId, repoId))
    .get();
  return Number(row?.s ?? 0);
}
