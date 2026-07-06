import { and, eq, gte } from "drizzle-orm";
import { db, schema } from "../db/client";
import { userToolTokens } from "../lib/detect-tokens";
import { sanitizeForMarkdown } from "../lib/handoff-template";

const SURFACE_WINDOW_DAYS = Math.max(1, parseInt(process.env.REPLEN_PRICING_SURFACE_DAYS ?? "14", 10) || 14);

export const pricingUserTokens = (productDeps: Set<string>, tags: Set<string>): Set<string> =>
  userToolTokens(productDeps, tags);

export type PricingPs = { changeId: number; line: string; token: string | null };

export async function pricingPs(userId: number, userTokens: Set<string>): Promise<PricingPs | null> {
  if (userTokens.size === 0) return null;
  const since = new Date(Date.now() - SURFACE_WINDOW_DAYS * 24 * 3600 * 1000);
  const changes = await db
    .select({
      id: schema.pricingChanges.id,
      toolId: schema.pricingChanges.toolId,
      detectedAt: schema.pricingChanges.detectedAt,
      summary: schema.pricingChanges.summary,
      plan: schema.pricingChanges.plan,
      vendor: schema.pricingTools.vendor,
      tool: schema.pricingTools.tool,
      detectTokens: schema.pricingTools.detectTokens,
    })
    .from(schema.pricingChanges)
    .innerJoin(schema.pricingTools, eq(schema.pricingChanges.toolId, schema.pricingTools.id))
    .where(gte(schema.pricingChanges.detectedAt, since));
  if (!changes.length) return null;

  const seen = new Set(
    (await db.select({ changeId: schema.pricingSurfaces.changeId }).from(schema.pricingSurfaces)
      .where(and(eq(schema.pricingSurfaces.userId, userId), gte(schema.pricingSurfaces.surfacedAt, since))))
      .map((r) => r.changeId),
  );
  const allSeen = new Set(
    (await db.select({ changeId: schema.pricingSurfaces.changeId }).from(schema.pricingSurfaces)
      .where(eq(schema.pricingSurfaces.userId, userId))).map((r) => r.changeId),
  );
  for (const s of seen) allSeen.add(s);

  const prefs = await db.select().from(schema.toolPrefs).where(eq(schema.toolPrefs.userId, userId));
  const planByToken = new Map<string, string>();
  for (const p of prefs) if (p.plan) planByToken.set(p.tool, p.plan.toLowerCase());
  const planScore = (c: typeof changes[number]): number => {
    let toks: string[] = [];
    try { toks = JSON.parse(c.detectTokens ?? "[]"); } catch { }
    const declared = toks.map((t) => planByToken.get(t)).find(Boolean);
    if (!declared) return 0;
    if (c.plan && declared.includes(c.plan.toLowerCase())) return 2;
    if (c.plan) return -1;
    return 1;
  };

  const eligible = changes
    .filter((c) => !allSeen.has(c.id))
    .filter((c) => {
      let toks: string[] = [];
      try { toks = JSON.parse(c.detectTokens ?? "[]"); } catch { }
      return toks.some((t) => userTokens.has(t));
    })
    .sort((a, b) => planScore(b) - planScore(a) || b.detectedAt.getTime() - a.detectedAt.getTime());
  if (!eligible.length) return null;

  const c = eligible[0];
  const name = c.tool.toLowerCase().includes(c.vendor.toLowerCase().split(" ")[0]) || c.tool === c.vendor
    ? c.tool
    : `${c.vendor} ${c.tool}`;
  const line = c.plan
    ? planScore(c) === 2
      ? `${name} changed pricing on YOUR plan (${c.summary}) — worth a look.`
      : `${name} updated their pricing (${c.summary}) — worth a look.`
    : `${name}'s pricing page changed — worth a look.`;
  let cToks: string[] = [];
  try { cToks = JSON.parse(c.detectTokens ?? "[]"); } catch { }
  return { changeId: c.id, line: sanitizeForMarkdown(line), token: cToks.find((t) => userTokens.has(t)) ?? null };
}
