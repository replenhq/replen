import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { repoCiMatch } from "@/lib/resolve-repo";
import { authenticate, corsHeaders } from "../_auth";

export async function GET(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });

  const url = new URL(req.url);
  const repoFilter = url.searchParams.get("repo")?.trim().toLowerCase() || null;

  const user = await db
    .select({
      lastViewedAt: schema.users.lastViewedAt,
      lastMcpCheckAt: schema.users.lastMcpCheckAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, auth.userId))
    .get();

  const viewedMs = user?.lastViewedAt ? +user.lastViewedAt : 0;
  const checkedMs = user?.lastMcpCheckAt ? +user.lastMcpCheckAt : 0;
  const cursor = new Date(Math.max(viewedMs, checkedMs));

  await db
    .update(schema.users)
    .set({ lastMcpCheckAt: new Date() })
    .where(eq(schema.users.id, auth.userId));

  let scopedProjectIds: number[] | null = null;
  if (repoFilter) {
    const rows = await db
      .select({ id: schema.projectProfiles.id })
      .from(schema.projectProfiles)
      .where(
        and(
          eq(schema.projectProfiles.userId, auth.userId),
          sql`LOWER(${schema.projectProfiles.githubFullName}) = ${repoFilter}`,
        ),
      );
    if (rows.length === 0) {
      return NextResponse.json(
        { hasNew: false, count: 0, scopedTo: repoFilter, since: cursor.toISOString() },
        { headers: corsHeaders },
      );
    }
    scopedProjectIds = rows.map((r) => r.id);
  }

  const tier = auth.settings.subscriptionTier ?? "skill";

  if (tier === "skill") {
    return handleSkillTier({ userId: auth.userId, cursor, scopedProjectIds, repoFilter });
  }

  const conds = [
    eq(schema.matches.userId, auth.userId),
    gt(schema.matches.createdAt, cursor),
    ne(schema.matches.userStatus, "hidden"),
    isNull(schema.matches.archivedAt),
    inArray(schema.matches.relevance, ["high", "medium"]),
  ];
  if (scopedProjectIds) {
    conds.push(inArray(schema.matches.projectId, scopedProjectIds));
  }

  const fresh = await db
    .select()
    .from(schema.matches)
    .where(and(...conds))
    .orderBy(desc(schema.matches.relevanceScore))
    .limit(5);

  if (fresh.length === 0) {
    return NextResponse.json(
      { hasNew: false, count: 0, scopedTo: repoFilter ?? null, since: cursor.toISOString() },
      { headers: corsHeaders },
    );
  }

  const repoIds = [...new Set(fresh.map((m) => m.repoId))];
  const repos = await db.select().from(schema.repos).where(inArray(schema.repos.id, repoIds));
  const repoMap = new Map(repos.map((r) => [r.id, r]));

  const projectIds = [...new Set(fresh.map((m) => m.projectId).filter((x): x is number => !!x))];
  const projectMap = new Map<number, typeof schema.projectProfiles.$inferSelect>();
  if (projectIds.length) {
    const ps = await db
      .select()
      .from(schema.projectProfiles)
      .where(
        and(
          eq(schema.projectProfiles.userId, auth.userId),
          inArray(schema.projectProfiles.id, projectIds),
        ),
      );
    for (const p of ps) projectMap.set(p.id, p);
  }

  const matches = fresh.map((m) => {
    const r = repoMap.get(m.repoId);
    const p = m.projectId ? projectMap.get(m.projectId) : null;
    const oneLine = (m.summary ?? "").split("\n")[0]?.slice(0, 160) ?? "";
    return {
      matchId: m.id,
      repo: r ? `${r.owner}/${r.name}` : null,
      project: p?.slug ?? "_general",
      relevance: m.relevance,
      relevanceScore: m.relevanceScore,
      effortBand: m.effortBand,
      oneLine,
    };
  });

  return NextResponse.json(
    {
      hasNew: true,
      count: matches.length,
      scopedTo: repoFilter ?? null,
      since: cursor.toISOString(),
      matches,
      nextStep: "Call replen_today for the full writeups.",
    },
    { headers: corsHeaders },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}

async function handleSkillTier({
  userId,
  cursor,
  scopedProjectIds,
  repoFilter,
}: {
  userId: number;
  cursor: Date;
  scopedProjectIds: number[] | null;
  repoFilter: string | null;
}): Promise<NextResponse> {
  const stateRows = await db
    .select({ repoId: schema.userMatchState.repoId })
    .from(schema.userMatchState)
    .where(and(
      eq(schema.userMatchState.userId, userId),
      inArray(schema.userMatchState.status, ["starred", "hidden", "handed_off"]),
    ));
  const excludedRepoIds = new Set(stateRows.map((r) => r.repoId));

  const fresh = await db
    .select()
    .from(schema.candidates)
    .where(and(
      eq(schema.candidates.userId, userId),
      gt(schema.candidates.fetchedAt, cursor),
    ))
    .orderBy(desc(schema.candidates.score), desc(schema.candidates.fetchedAt))
    .limit(50);

  if (fresh.length === 0) {
    return NextResponse.json(
      { hasNew: false, count: 0, scopedTo: repoFilter ?? null, since: cursor.toISOString() },
      { headers: corsHeaders },
    );
  }

  const preview: Array<{
    matchId: number;
    repo: string | null;
    project: string;
    relevance: string;
    relevanceScore: number | null;
    effortBand: string | null;
    oneLine: string;
  }> = [];
  for (const c of fresh) {
    if (preview.length >= 5) break;
    if (!c.githubUrl) continue;
    const m = c.githubUrl.match(/github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#]|$)/i);
    if (!m) continue;
    const owner = m[1];
    const name = m[2];
    const r = await db
      .select()
      .from(schema.repos)
      .where(repoCiMatch(owner, name))
      .get();
    if (!r) continue;
    if (excludedRepoIds.has(r.id)) continue;
    void scopedProjectIds;
    preview.push({
      matchId: c.id,
      repo: `${r.owner}/${r.name}`,
      project: "_general",
      relevance: classifyRelevance(c.score),
      relevanceScore: c.score,
      effortBand: null,
      oneLine: (c.title ?? r.description ?? "").slice(0, 160),
    });
  }

  if (preview.length === 0) {
    return NextResponse.json(
      { hasNew: false, count: 0, scopedTo: repoFilter ?? null, since: cursor.toISOString() },
      { headers: corsHeaders },
    );
  }

  return NextResponse.json(
    {
      hasNew: true,
      count: preview.length,
      scopedTo: repoFilter ?? null,
      since: cursor.toISOString(),
      matches: preview,
      nextStep: "Call replen_match to triage these in-session.",
    },
    { headers: corsHeaders },
  );
}

function classifyRelevance(score: number | null): string {
  if (score == null) return "general-awareness";
  if (score >= 500) return "high";
  if (score >= 50) return "medium";
  return "general-awareness";
}
