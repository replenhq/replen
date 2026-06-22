import { db, schema } from "../db/client";
import { errorMsg } from "../lib/error-msg";
import { candidateEmbeddingText, embedBatch, serialiseEmbedding } from "../lib/embeddings";
import { fetchReadmeHead } from "../catalogue/builder";
import { modalityFromTopics, type Modality } from "../projects/modality";
import { classifyRepos, type RepoClassification, type RepoKind } from "../catalogue/classify";
import { sql, eq, isNull, and, gte } from "drizzle-orm";
import { hnFetcher } from "./hn";
import { redditFetcher } from "./reddit";
import { ghTrendingFetcher } from "./gh-trending";
import { ossinsightTrendingFetcher } from "./ossinsight-trending";
import { ghSearchFetcher } from "./gh-search";
import { ghSearchRecentFetcher } from "./gh-search-recent";
import { ghTargetedSearchFetcher } from "./gh-targeted-search";
import { stackWatchFetcher } from "./stack-watch";
import { specWatchFetcher } from "./spec-watch";
import { healthWatchFetcher } from "./health-watch";
import { securityWatchFetcher } from "./security-watch";
import { historicalSearchFetcher } from "./historical-search";
import { threadsFetcher } from "./threads";
import { tiktokFetcher } from "./tiktok";
import type { Fetcher } from "./types";
import type { UserConfig } from "../scheduler/user-config";
import { withRunConfig } from "../analyzer/run-context";

const FETCHER_TIMEOUT_MS = Math.max(5_000, parseInt(process.env.REPLEN_FETCHER_TIMEOUT_MS ?? "45000", 10) || 45_000);

function withFetcherTimeout<T>(p: Promise<T>, fallback: T, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[fetch] ${label} timed out after ${FETCHER_TIMEOUT_MS}ms — skipping this source for the run`);
      resolve(fallback);
    }, FETCHER_TIMEOUT_MS);
  });
  void p.then(() => clearTimeout(timer), () => clearTimeout(timer));
  return Promise.race([p.catch(() => fallback), timeout]);
}

const DISCOVERED_FETCHERS: Fetcher[] = [
  hnFetcher,
  redditFetcher,
  ghTrendingFetcher,
  ossinsightTrendingFetcher,
  ghSearchFetcher,
  ghSearchRecentFetcher,
  historicalSearchFetcher,
  threadsFetcher,
  tiktokFetcher,
];

const SCOUTED_FETCHERS: Fetcher[] = [ghTargetedSearchFetcher, stackWatchFetcher, specWatchFetcher, healthWatchFetcher, securityWatchFetcher];

const FETCHERS: Fetcher[] = [...DISCOVERED_FETCHERS, ...SCOUTED_FETCHERS];

export async function runFetchers(userId: number, cfg: UserConfig): Promise<{ inserted: number; total: number }> {
  return runWithConfig(userId, cfg, FETCHERS);
}

export async function runDiscoveredFetchers(userId: number, cfg: UserConfig): Promise<{ inserted: number; total: number }> {
  return runWithConfig(userId, cfg, DISCOVERED_FETCHERS);
}

export async function runScoutedFetchers(userId: number, cfg: UserConfig): Promise<{ inserted: number; total: number }> {
  return runWithConfig(userId, cfg, SCOUTED_FETCHERS);
}

function runWithConfig(userId: number, cfg: UserConfig, fetchers: Fetcher[]): Promise<{ inserted: number; total: number }> {
  return withRunConfig(
    {
      llmPrimaryApiKey: cfg.llmPrimaryApiKey,
      llmPrimaryBaseUrl: cfg.llmPrimaryBaseUrl,
      llmPrimaryModel: cfg.llmPrimaryModel,
      deepseekApiKey: cfg.deepseekApiKey,
      githubToken: cfg.githubToken,
      redditSubs: cfg.redditSubs,
      threadsHandles: cfg.threadsHandles,
      tiktokHandles: cfg.tiktokHandles,
    },
    () => runFetchersInner(userId, cfg, fetchers)
  );
}

async function runFetchersInner(userId: number, cfg: UserConfig, fetchers: Fetcher[]): Promise<{ inserted: number; total: number }> {
  const now = new Date();
  const ctx = { detectedLanguages: cfg.detectedLanguages ?? null, userId };

  const results = await Promise.all(
    fetchers.map(async (f) => {
      try {
        const items = await withFetcherTimeout(f.run(ctx), [], `user=${userId} ${f.name}`);
        console.log(`[fetch] user=${userId} ${f.name}: ${items.length} items`);
        return items;
      } catch (e) {
        console.error(`[fetch] ${f.name} failed: ${errorMsg(e)}`);
        return [];
      }
    })
  );
  const items = results.flat();
  const total = items.length;
  if (total === 0) return { inserted: 0, total: 0 };

  const rows = items.map((it) => ({
    userId,
    source: it.source,
    sourceItemId: it.sourceItemId,
    title: it.title,
    url: it.url,
    githubUrl: it.githubUrl,
    author: it.author,
    score: it.score,
    postedAt: it.postedAt,
    fetchedAt: now,
    rawJson: JSON.stringify(it.raw),
    primaryLanguage: it.primaryLanguage ?? null,
    topics: it.topics ? JSON.stringify(it.topics) : null,
    repoShape: it.repoShape ?? null,
  }));
  let inserted = 0;
  try {
    const result = await db
      .insert(schema.candidates)
      .values(rows)
      .onConflictDoNothing({ target: [schema.candidates.userId, schema.candidates.source, schema.candidates.sourceItemId] });
    inserted = result.rowsAffected;
  } catch (e) {
    console.warn(`[fetch] batch insert failed; falling back to per-row`, e);
    for (const row of rows) {
      try {
        const r = await db
          .insert(schema.candidates)
          .values(row)
          .onConflictDoNothing({ target: [schema.candidates.userId, schema.candidates.source, schema.candidates.sourceItemId] });
        if (r.rowsAffected > 0) inserted++;
      } catch (err) {
        console.warn(`[fetch] insert failed for ${row.source}:${row.sourceItemId}`, err);
      }
    }
  }

  try {
    await backfillCandidateEmbeddings(userId, now, cfg.githubToken);
  } catch (e) {
    console.warn(`[fetch] user=${userId} embedding backfill failed:`, errorMsg(e));
  }

  return { inserted, total };
}

const EMBED_BATCH_SIZE = 100;
const EMBED_BATCH_CAP = 5;
const EMBED_HORIZON_DAYS = 30;

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function backfillCandidateEmbeddings(userId: number, asOf: Date, githubToken: string | undefined): Promise<void> {
  const horizon = new Date(asOf.getTime() - EMBED_HORIZON_DAYS * 24 * 3600 * 1000);
  for (let batch = 0; batch < EMBED_BATCH_CAP; batch++) {
    const pending = await db
      .select()
      .from(schema.candidates)
      .where(and(
        eq(schema.candidates.userId, userId),
        isNull(schema.candidates.embedding),
        gte(schema.candidates.fetchedAt, horizon),
      ))
      .orderBy(schema.candidates.id)
      .limit(EMBED_BATCH_SIZE);
    if (pending.length === 0) return;

    const classifyInput = pending.map((c) => ({
      fullName: c.githubUrl?.toLowerCase().match(/github\.com\/([^/]+\/[^/#?]+)/)?.[1] ?? c.title ?? "?",
      description: extractDescription(c.rawJson),
      topics: (c.topics ? safeParseStringArray(c.topics) : []) ?? [],
      stars: null as number | null,
    }));
    const chunks: Array<typeof classifyInput> = [];
    for (let j = 0; j < classifyInput.length; j += 25) chunks.push(classifyInput.slice(j, j + 25));
    const cls: RepoClassification[] = (await Promise.all(chunks.map((ch) => classifyRepos(ch)))).flat();
    const readmeHeads = await mapLimit(pending, 8, async (c) => {
      const fullName = c.githubUrl?.toLowerCase().match(/github\.com\/([^/]+\/[^/#?]+)/)?.[1] ?? null;
      return c.readmeHead ?? (fullName ? await fetchReadmeHead(fullName, githubToken) : null);
    });
    const enriched = pending.map((c, i) => {
      const topics = c.topics ? safeParseStringArray(c.topics) : null;
      const k: RepoClassification = cls[i] ?? { kind: "unknown" as RepoKind, modality: [] as Modality[], summary: "" };
      const modality: Modality[] = [...new Set<Modality>([...modalityFromTopics(topics ?? []), ...k.modality])];
      const summary = k.summary || c.capabilitySummary || null;
      const text = candidateEmbeddingText({
        title: c.title,
        description: extractDescription(c.rawJson),
        topics,
        repoShape: c.repoShape,
        primaryLanguage: c.primaryLanguage,
        readmeHead: readmeHeads[i],
        capabilitySummary: summary,
      });
      return { modality, readmeHead: readmeHeads[i], text, summary, kind: k.kind };
    });
    const results = await embedBatch(enriched.map((e) => e.text));
    let writes = 0;
    for (let i = 0; i < pending.length; i++) {
      const r = results[i];
      if (!r) continue;
      await db
        .update(schema.candidates)
        .set({
          embedding: serialiseEmbedding(r.vector),
          embeddingContentHash: r.contentHash,
          embeddingGeneratedAt: r.generatedAt,
          readmeHead: enriched[i].readmeHead ?? pending[i].readmeHead,
          modality: JSON.stringify(enriched[i].modality),
          capabilitySummary: enriched[i].summary ?? pending[i].capabilitySummary,
          classifierKind: enriched[i].kind !== "unknown" ? enriched[i].kind : pending[i].classifierKind,
        })
        .where(eq(schema.candidates.id, pending[i].id));
      writes++;
    }
    console.log(`[embeddings] user=${userId} batch ${batch+1}/${EMBED_BATCH_CAP}: embedded ${writes}/${pending.length}`);
    if (writes === 0) {
      return;
    }
    if (pending.length < EMBED_BATCH_SIZE) return;
  }
}

function extractDescription(rawJson: string | null): string | null {
  if (!rawJson) return null;
  try {
    const r = JSON.parse(rawJson) as { description?: string };
    return r.description?.trim() || null;
  } catch {
    return null;
  }
}

function safeParseStringArray(raw: string): string[] | null {
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a.filter((s): s is string => typeof s === "string") : null;
  } catch {
    return null;
  }
}
