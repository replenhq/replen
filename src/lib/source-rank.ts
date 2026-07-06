import { db, schema } from "@/db/client";
import { and, eq, isNotNull, sql } from "drizzle-orm";

export const SOURCE_RANK: string[] = ["tiktok", "threads", "reddit", "hn", "gh-trending", "ossinsight-trending"];

export function sourceKind(source: string): string {
  const colon = source.indexOf(":");
  return colon === -1 ? source : source.slice(0, colon);
}

export function sourceRank(source: string): number {
  const idx = SOURCE_RANK.indexOf(sourceKind(source));
  return idx === -1 ? SOURCE_RANK.length : idx;
}

export async function getSourceQualityWeights(userId: number): Promise<Map<string, number>> {
  const rows = await db
    .select({
      kind: schema.matches.sourceKind,
      good: sql<number>`sum(case when ${schema.matches.userFeedback} = 'good' then 1 else 0 end)`,
      bad: sql<number>`sum(case when ${schema.matches.userFeedback} = 'bad' then 1 else 0 end)`,
    })
    .from(schema.matches)
    .where(and(eq(schema.matches.userId, userId), isNotNull(schema.matches.sourceKind)))
    .groupBy(schema.matches.sourceKind);

  const weights = new Map<string, number>();
  for (const r of rows) {
    if (!r.kind) continue;
    const g = Number(r.good ?? 0);
    const b = Number(r.bad ?? 0);
    const PRIOR = 2;
    const raw = (g + PRIOR) / (b + PRIOR);
    weights.set(r.kind, Math.max(0.25, Math.min(2.0, raw)));
  }
  return weights;
}

export function parseTrendingMembership(
  source: string,
  rawJson: string | null | undefined,
): { windows: string[]; multiplier: number } | null {
  const kind = sourceKind(source);
  if (kind !== "gh-trending" && kind !== "ossinsight-trending") return null;
  if (!rawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (kind === "gh-trending") {
    const w = (parsed as { windows?: unknown }).windows;
    if (!Array.isArray(w)) return null;
    const windows = w.filter((x): x is string => typeof x === "string");
    const hasD = windows.includes("daily");
    const hasW = windows.includes("weekly");
    const hasM = windows.includes("monthly");
    let multiplier = 1.0;
    if (hasD && hasW && hasM) multiplier = 1.5;
    else if (hasW && hasM) multiplier = 1.3;
    else if (hasW || hasM) multiplier = 1.1;
    return { windows, multiplier };
  }
  const p = (parsed as { periods?: unknown }).periods;
  if (!Array.isArray(p)) return null;
  const periods = p.filter((x): x is string => typeof x === "string");
  const has3m = periods.includes("past_3_months");
  const hasM = periods.includes("past_month");
  let multiplier = 1.0;
  if (has3m && hasM) multiplier = 1.4;
  else if (has3m) multiplier = 1.25;
  return { windows: periods, multiplier };
}
