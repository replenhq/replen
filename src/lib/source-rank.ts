import { db, schema } from "@/db/client";
import { and, eq, isNotNull, sql } from "drizzle-orm";

export const SOURCE_RANK: string[] = ["tiktok", "threads", "reddit", "hn", "gh-trending"];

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
    const raw = (g + 1) / (b + 1);
    weights.set(r.kind, Math.max(0.25, Math.min(2.0, raw)));
  }
  return weights;
}
