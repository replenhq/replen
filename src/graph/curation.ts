import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";

export type CurationRule = { action: string; target: string | null };

const normCap = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export async function loadCurationMap(userId: number): Promise<Map<string, CurationRule>> {
  const rows = await db
    .select()
    .from(schema.capabilityCurations)
    .where(eq(schema.capabilityCurations.userId, userId));
  return new Map(rows.map((c) => [c.normLabel, { action: c.action, target: c.target ?? null }]));
}

export function applyCuration(
  label: string,
  provenance: string,
  byKey: Map<string, CurationRule>,
): { label: string; provenance: string } | null {
  const rule = byKey.get(normCap(label));
  if (!rule) return { label, provenance };
  if (rule.action === "delete") return null;
  let effLabel = label;
  let effProvenance = provenance;
  if ((rule.action === "rename" || rule.action === "merge") && rule.target) effLabel = rule.target;
  if (rule.action === "confirm") effProvenance = "grounded";
  return { label: effLabel, provenance: effProvenance };
}
