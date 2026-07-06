import { db, schema } from "@/db/client";
import { and, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { cosineSimilarity, parseStoredEmbedding } from "@/lib/embeddings";

export type PromotedCandidate = {
  candidateId: number | null;
  repoId: number;
  repo: string;
  url: string | null;
  description: string | null;
  stars: number | null;
  language: string | null;
  license: string | null;
  topics: string[];
  repoShape: string | null;
  source: string;
  postedAt: string | null;
  pushedAt: string | null;
  whyShortlisted: string;
  cosine: number;
};

export function promoteConfig() {
  return {
    similarCosine: Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_SIMILAR_PROJECT_COSINE ?? "0.6"))),
    maxPromotions: Math.max(0, parseInt(process.env.REPLEN_PROMOTE_MAX ?? "3", 10) || 3),
    scanLimit: Math.max(100, parseInt(process.env.REPLEN_PROMOTE_SCAN ?? "2000", 10) || 2000),
    minEndorsers: Math.max(2, parseInt(process.env.REPLEN_PROMOTE_MIN_USERS ?? "2", 10) || 2),
  };
}

export async function findSimilarProjectPromotions(opts: {
  userId: number;
  projectEmbedding: number[];
  excludeRepoIds: Set<number>;
}): Promise<PromotedCandidate[]> {
  const { userId, projectEmbedding, excludeRepoIds } = opts;
  const { similarCosine, maxPromotions, scanLimit, minEndorsers } = promoteConfig();
  if (maxPromotions === 0) return [];

  const rows = await db
    .select({
      repoId: schema.triageEvents.repoId,
      uid: schema.triageEvents.userId,
      projEmbedding: schema.projectProfiles.embedding,
    })
    .from(schema.triageEvents)
    .innerJoin(schema.projectProfiles, eq(schema.projectProfiles.id, schema.triageEvents.projectId))
    .innerJoin(schema.users, eq(schema.users.id, schema.triageEvents.userId))
    .where(and(
      ne(schema.triageEvents.userId, userId),
      ne(schema.users.role, "test"),
      inArray(schema.triageEvents.verdict, ["adopt", "port"]),
      isNotNull(schema.projectProfiles.embedding),
    ))
    .orderBy(desc(schema.triageEvents.createdAt))
    .limit(scanLimit);

  const bestSimByRepo = new Map<number, number>();
  const endorsersByRepo = new Map<number, Set<number>>();
  for (const r of rows) {
    if (excludeRepoIds.has(r.repoId)) continue;
    const emb = parseStoredEmbedding(r.projEmbedding ?? null);
    if (!emb) continue;
    const sim = cosineSimilarity(projectEmbedding, emb);
    if (!Number.isFinite(sim) || sim < similarCosine) continue;
    const prev = bestSimByRepo.get(r.repoId);
    if (prev === undefined || sim > prev) bestSimByRepo.set(r.repoId, sim);
    let us = endorsersByRepo.get(r.repoId);
    if (!us) { us = new Set(); endorsersByRepo.set(r.repoId, us); }
    us.add(r.uid);
  }
  for (const [repoId, users] of endorsersByRepo) {
    if (users.size < minEndorsers) bestSimByRepo.delete(repoId);
  }
  if (bestSimByRepo.size === 0) return [];

  const top = [...bestSimByRepo.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxPromotions);
  const topRepoIds = top.map(([repoId]) => repoId);

  const repoRows = await db
    .select()
    .from(schema.repos)
    .where(inArray(schema.repos.id, topRepoIds));
  const repoById = new Map(repoRows.map((r) => [r.id, r]));

  const out: PromotedCandidate[] = [];
  for (const [repoId, sim] of top) {
    const r = repoById.get(repoId);
    if (!r) continue;
    const pct = (Math.round((sim * 100) / 5) * 5).toString();
    out.push({
      candidateId: null,
      repoId,
      repo: `${r.owner}/${r.name}`,
      url: r.url,
      description: r.description,
      stars: r.stars,
      language: r.primaryLanguage,
      license: r.license,
      topics: [],
      repoShape: null,
      source: "cross-user-promote",
      postedAt: null,
      pushedAt: r.pushedAt?.toISOString() ?? null,
      whyShortlisted: `endorsed by a similar project (${pct}% alike) — adopted or ported by another team working on something like this`,
      cosine: sim,
    });
  }
  return out;
}
