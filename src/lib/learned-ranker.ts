import { and, eq, isNull, or, desc } from "drizzle-orm";
import { db, schema } from "../db/client";

export type LearnedRankerModel = {
  featureNames: string[];
  weights: number[];
  mean: number[];
  sd: number[];
  base: number;
  facetPriors: Record<string, number>;
  facetCounts: Record<string, number>;
  cosineOnly: number[] | null;
  sat: number;
  userId: number | null;
  auc: number | null;
};

const nf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function learnedRankEnabled(): boolean {
  const v = (process.env.REPLEN_LEARNED_RANK ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export async function loadActiveRankerModel(userId: number): Promise<LearnedRankerModel | null> {
  const rows = await db
    .select()
    .from(schema.rankerWeights)
    .where(and(eq(schema.rankerWeights.active, true), or(eq(schema.rankerWeights.userId, userId), isNull(schema.rankerWeights.userId))))
    .orderBy(desc(schema.rankerWeights.userId))
    .all();
  if (!rows.length) return null;
  const chosen = rows.find((r) => r.userId === userId) ?? rows.find((r) => r.userId === null);
  if (!chosen) return null;
  return parseStoredModel(chosen);
}

export function parseStoredModel(row: typeof schema.rankerWeights.$inferSelect): LearnedRankerModel | null {
  try {
    const featureNames = JSON.parse(row.featureNames) as string[];
    const weights = JSON.parse(row.weights) as number[];
    const std = JSON.parse(row.standardization) as {
      mean: number[]; sd: number[]; base: number;
      facetPriors?: Record<string, number>; facetCounts?: Record<string, number>;
      cosineOnly?: number[]; sat?: number;
    };
    if (!Array.isArray(weights) || weights.length !== featureNames.length + 1) return null;
    if (!Array.isArray(std.mean) || !Array.isArray(std.sd)) return null;
    return {
      featureNames,
      weights,
      mean: std.mean,
      sd: std.sd,
      base: typeof std.base === "number" ? std.base : 0,
      facetPriors: std.facetPriors ?? {},
      facetCounts: std.facetCounts ?? {},
      cosineOnly: Array.isArray(std.cosineOnly) && std.cosineOnly.length === 2 ? std.cosineOnly : null,
      sat: typeof std.sat === "number" && std.sat > 0 ? std.sat : 4,
      userId: row.userId,
      auc: row.auc,
    };
  } catch {
    return null;
  }
}

export function learnedRankScore(
  m: LearnedRankerModel,
  feats: { cosine: number; facet: string | null; covered: boolean; stars: number | null },
): number {
  const zcos = (feats.cosine - m.mean[0]) / (m.sd[0] || 1);
  const facetKey = feats.facet != null ? nf(feats.facet) : "";
  const facetPrior = facetKey && m.facetPriors[facetKey] != null ? m.facetPriors[facetKey] : m.base;
  const x = [
    zcos,
    facetPrior - m.mean[1],
    feats.covered ? 1 : 0,
    0,
    (Math.log1p(feats.stars ?? 0) - m.mean[4]) / (m.sd[4] || 1),
  ];
  let z = m.weights[m.weights.length - 1];
  for (let k = 0; k < x.length; k++) z += m.weights[k] * x[k];
  const sL = sigmoid(z);
  if (!m.cosineOnly) return sL;
  const sC = sigmoid(m.cosineOnly[0] * zcos + m.cosineOnly[1]);
  const conf = Math.min(1, (facetKey ? (m.facetCounts[facetKey] ?? 0) : 0) / (m.sat || 4));
  return conf * sL + (1 - conf) * sC;
}
