import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { authenticate, corsHeaders } from "../../mcp/_auth";
import { checkEligibility } from "@/analyzer/eligibility";
import type { RepoShape } from "@/fetchers/repo-shape";
import { cosineSimilarity, parseStoredEmbedding } from "@/lib/embeddings";
import { globalDemoteThresholds, isGloballyDemoted } from "@/lib/repo-quality";
import { findSimilarProjectPromotions } from "@/lib/cross-user-promote";
import { parseTechSummaryDeps } from "@/fetchers/stack-watch/registry";

export async function GET(req: Request) {
  const auth = await authenticate(req);
  if (!auth) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  }

  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "20", 10) || 20, 1), 50);
  const repoFilter = url.searchParams.get("repo")?.trim().toLowerCase() || null;

  const FIRSTRUN_DAYS = Math.min(365, Math.max(1, parseInt(process.env.REPLEN_FIRSTRUN_DAYS ?? "180", 10) || 180));
  const STEADY_DAYS = Math.min(90, Math.max(1, parseInt(process.env.REPLEN_STEADY_DAYS ?? "7", 10) || 7));
  const explicitDays = url.searchParams.get("days");
  let days: number;
  let windowReason: string;
  if (explicitDays !== null && explicitDays.trim() !== "") {
    days = Math.min(365, Math.max(1, parseInt(explicitDays, 10) || STEADY_DAYS));
    windowReason = "explicit";
  } else {
    const prior = await db
      .select({ id: schema.userMatchState.id })
      .from(schema.userMatchState)
      .where(eq(schema.userMatchState.userId, auth.userId))
      .limit(1);
    const firstRun = prior.length === 0;
    days = firstRun ? FIRSTRUN_DAYS : STEADY_DAYS;
    windowReason = firstRun ? "first-run" : "steady";
  }

  const filterMode = (auth.settings.filterMode ?? "tags") as "zero-knowledge" | "tags" | "fingerprint";

  let scopedProjectId: number | null = null;
  let scopedProject: typeof schema.projectProfiles.$inferSelect | null = null;
  if (repoFilter) {
    let p = await db
      .select()
      .from(schema.projectProfiles)
      .where(and(
        eq(schema.projectProfiles.userId, auth.userId),
        sql`LOWER(${schema.projectProfiles.githubFullName}) = ${repoFilter}`,
      ))
      .get();

    if (!p && repoFilter.includes("/")) {
      const namePart = repoFilter.slice(repoFilter.indexOf("/") + 1);
      const byName = await db
        .select()
        .from(schema.projectProfiles)
        .where(and(
          eq(schema.projectProfiles.userId, auth.userId),
          sql`LOWER(substr(${schema.projectProfiles.githubFullName}, instr(${schema.projectProfiles.githubFullName}, '/') + 1)) = ${namePart}`,
        ));
      if (byName.length > 0) {
        byName.sort((a, b) =>
          (Number(!!(b.active && b.included)) - Number(!!(a.active && a.included))) ||
          (Number(b.embedding != null) - Number(a.embedding != null)) ||
          ((b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0)),
        );
        p = byName[0];
      }
    }

    if (p && p.active && p.included) {
      scopedProjectId = p.id;
      scopedProject = p;
    } else {
      return NextResponse.json(
        {
          filterMode,
          scopedTo: repoFilter,
          days,
          totalConsidered: 0,
          afterEligibility: 0,
          afterFilter: 0,
          candidates: [],
          displayText: null,
          note: p
            ? "project is excluded from matching on /projects; pass repo='' for the global firehose"
            : "repo not in your project list — this project isn't set up with Replen. Do NOT triage the global firehose (it's noise for this codebase). Instead, offer to onboard it: (1) git init + create the GitHub repo via `gh` if there's no remote, (2) write a README + a Replen-optimised CLAUDE.md so the scorer can read the project, (3) register it + add domain tags at app.replen.dev/projects, then re-run. Lead with a one-line offer.",
        },
        { headers: corsHeaders },
      );
    }
  }

  let userTagSet = new Set<string>();
  if (filterMode === "tags" || filterMode === "fingerprint") {
    const tagSourceRows = scopedProjectId
      ? [scopedProject!]
      : await db
          .select()
          .from(schema.projectProfiles)
          .where(and(
            eq(schema.projectProfiles.userId, auth.userId),
            eq(schema.projectProfiles.active, true),
            eq(schema.projectProfiles.included, true),
          ));
    for (const p of tagSourceRows) {
      if (!p.tags) continue;
      try {
        const arr = JSON.parse(p.tags);
        if (Array.isArray(arr)) {
          for (const t of arr) {
            if (typeof t === "string") userTagSet.add(t.toLowerCase());
          }
        }
      } catch {
      }
    }
  }

  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  const cands = await db
    .select()
    .from(schema.candidates)
    .where(and(
      eq(schema.candidates.userId, auth.userId),
      gte(schema.candidates.fetchedAt, since),
    ))
    .orderBy(desc(schema.candidates.score), desc(schema.candidates.fetchedAt))
    .limit(500);

  const totalConsidered = cands.length;

  const COOLOFF_HOURS = Math.max(0, parseInt(process.env.REPLEN_RESURFACE_COOLOFF_HOURS ?? "48", 10) || 48);
  const MAX_SURFACES = Math.max(1, parseInt(process.env.REPLEN_RESURFACE_MAX ?? "3", 10) || 3);
  const cooloffSince = new Date(Date.now() - COOLOFF_HOURS * 3600 * 1000);

  const stateRows = await db
    .select({
      repoId: schema.userMatchState.repoId,
      status: schema.userMatchState.status,
      surfacedAt: schema.userMatchState.surfacedAt,
      surfacedCount: schema.userMatchState.surfacedCount,
    })
    .from(schema.userMatchState)
    .where(eq(schema.userMatchState.userId, auth.userId));
  const excludedRepoIds = new Set<number>();
  for (const r of stateRows) {
    if (r.status === "starred" || r.status === "hidden" || r.status === "handed_off") {
      excludedRepoIds.add(r.repoId);
    } else if (r.status === "surfaced") {
      const tooMany = r.surfacedCount >= MAX_SURFACES;
      const tooRecent = r.surfacedAt != null && r.surfacedAt > cooloffSince;
      if (tooMany || tooRecent) excludedRepoIds.add(r.repoId);
    }
  }

  const triageRows = await db
    .select({
      repoId: schema.triageEvents.repoId,
      verdict: schema.triageEvents.verdict,
      createdAt: schema.triageEvents.createdAt,
    })
    .from(schema.triageEvents)
    .where(eq(schema.triageEvents.userId, auth.userId));
  const latestVerdictByRepo = new Map<number, { verdict: string; at: number }>();
  for (const t of triageRows) {
    const at = t.createdAt ? t.createdAt.getTime() : 0;
    const prev = latestVerdictByRepo.get(t.repoId);
    if (!prev || at >= prev.at) latestVerdictByRepo.set(t.repoId, { verdict: t.verdict, at });
  }
  for (const [repoId, v] of latestVerdictByRepo) {
    if (v.verdict === "skip") excludedRepoIds.add(repoId);
  }

  const { minUsers: demoteMinUsers } = globalDemoteThresholds();
  const demoteRows = await db
    .select({
      repoId: schema.repoQuality.repoId,
      skipUsers: schema.repoQuality.skipUsers,
      totalUsers: schema.repoQuality.totalUsers,
    })
    .from(schema.repoQuality)
    .where(gte(schema.repoQuality.totalUsers, demoteMinUsers));
  for (const q of demoteRows) {
    if (isGloballyDemoted(q)) excludedRepoIds.add(q.repoId);
  }

  const eligibilityCtx = {
    detectedLanguages: auth.settings.detectedLanguages ?? null,
    knownDeps: null,
  };
  type CandidateRow = typeof schema.candidates.$inferSelect;
  const eligible: CandidateRow[] = [];
  for (const c of cands) {
    const owner = c.githubUrl ? extractOwnerName(c.githubUrl)?.owner ?? null : null;
    const name = c.githubUrl ? extractOwnerName(c.githubUrl)?.name ?? null : null;
    const v = checkEligibility(
      {
        primaryLanguage: c.primaryLanguage,
        repoShape: (c.repoShape as RepoShape | null) ?? null,
        postedAt: c.postedAt,
        score: c.score,
        source: c.source,
        owner,
        name,
      },
      eligibilityCtx,
    );
    if (v.eligible) eligible.push(c);
  }
  const afterEligibility = eligible.length;

  const projectEmbedding = scopedProject
    ? parseStoredEmbedding(scopedProject.embedding ?? null)
    : null;

  const MIN_COSINE = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_MIN_COSINE ?? "0.48")));
  const applyFloor = !!scopedProject && filterMode !== "zero-knowledge";

  const scopedProjectDeps = parseTechSummaryDeps(scopedProject?.techSummary ?? null);

  type ScoredRow = CandidateRow & {
    whyShortlisted: string;
    relevance: number;
    cosine: number | null;
    depMatch: boolean;
  };
  const filtered: ScoredRow[] = [];
  for (const c of eligible) {
    const reasons: string[] = [];
    let relevance = 0;
    let topicHits: string[] = [];
    let langHit = false;

    if (filterMode === "zero-knowledge") {
      reasons.push("zero-knowledge mode: no per-user filter applied");
    } else if (filterMode === "tags" || filterMode === "fingerprint") {
      try {
        const candTopics: string[] = c.topics ? JSON.parse(c.topics) : [];
        topicHits = candTopics.map((t) => t.toLowerCase()).filter((t) => userTagSet.has(t));
      } catch {
      }
      langHit = !!(c.primaryLanguage && userTagSet.has(c.primaryLanguage.toLowerCase()));
      if (userTagSet.size === 0) {
        reasons.push("no project tags configured; showing unfiltered");
      } else if (topicHits.length === 0 && !langHit) {
        continue;
      } else {
        if (langHit) reasons.push(`language match: ${c.primaryLanguage}`);
        if (topicHits.length > 0) reasons.push(`topic overlap: ${topicHits.slice(0, 3).join(", ")}`);
        relevance = topicHits.length * 10 + (langHit ? 1 : 0);
      }
    }

    let cosine: number | null = null;
    if (projectEmbedding) {
      const candEmbedding = parseStoredEmbedding(c.embedding ?? null);
      if (candEmbedding) {
        const sim = cosineSimilarity(projectEmbedding, candEmbedding);
        if (Number.isFinite(sim)) {
          cosine = sim;
          reasons.push(`semantic similarity: ${(sim * 100).toFixed(0)}%`);
        }
      }
    }

    let depMatch = false;
    const stakeKind =
      c.source.startsWith("stack-watch:") ? "stack" :
      c.source.startsWith("spec-watch:") ? "spec" :
      c.source.startsWith("health-watch:") ? "health" : null;
    if (scopedProject && scopedProjectDeps.size > 0 && stakeKind) {
      let candTopics: string[] = [];
      try { candTopics = c.topics ? JSON.parse(c.topics) : []; } catch { }
      depMatch = candTopics.some((t) => typeof t === "string" && scopedProjectDeps.has(t.toLowerCase()));
      if (depMatch) {
        reasons.unshift(
          stakeKind === "spec" ? `a standard your code implements changed — ${c.title}` :
          stakeKind === "health" ? `an upstream you depend on needs attention — ${c.title}` :
          `you depend on this — new ${c.title}`,
        );
      }
    }

    if (applyFloor && !depMatch) {
      const clears = cosine !== null ? cosine >= MIN_COSINE : relevance > 0;
      if (!clears) continue;
    }

    filtered.push({
      ...c,
      whyShortlisted: reasons.join("; ") || "candidate eligible",
      relevance,
      cosine,
      depMatch,
    });
  }

  filtered.sort((a, b) => {
    if (a.cosine !== null && b.cosine !== null) return b.cosine - a.cosine;
    if (a.cosine !== null) return -1;
    if (b.cosine !== null) return 1;
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    return 0;
  });
  const afterFilter = filtered.length;

  const isFeedSource = (src: string) =>
    src.startsWith("stack-watch:") || src.startsWith("spec-watch:") || src.startsWith("health-watch:");
  const normalFiltered = filtered.filter((c) => !isFeedSource(c.source));
  const feedFiltered = filtered.filter((c) => isFeedSource(c.source));

  const ownerNamePairs = normalFiltered
    .map((c) => {
      const on = c.githubUrl ? extractOwnerName(c.githubUrl) : null;
      return on ? { ...c, owner: on.owner, name: on.name } : null;
    })
    .filter((x): x is (typeof filtered[number] & { owner: string; name: string }) => x !== null);

  const repoLookups = await Promise.all(
    ownerNamePairs.map(async (c) => {
      const r = await db
        .select()
        .from(schema.repos)
        .where(and(eq(schema.repos.owner, c.owner), eq(schema.repos.name, c.name)))
        .get();
      return { c, r };
    }),
  );

  const seenRepoIds = new Set<number>();
  const dedup = repoLookups.filter(({ r }) => {
    if (!r) return false;
    if (excludedRepoIds.has(r.id)) return false;
    if (seenRepoIds.has(r.id)) return false;
    seenRepoIds.add(r.id);
    return true;
  });

  type OutEntry = {
    candidateId: number | null;
    repoId: number | null;
    repo: string;
    title: string;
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
    cosine: number | null;
    promoted: boolean;
    dependencyMatch: boolean;
    projectMatch: string | null;
  };

  const ownOut: OutEntry[] = dedup.map(({ c, r }) => ({
    candidateId: c.id as number | null,
    repoId: r!.id,
    repo: `${r!.owner}/${r!.name}`,
    title: `${r!.owner}/${r!.name}`,
    url: r!.url,
    description: r!.description,
    stars: r!.stars,
    language: r!.primaryLanguage,
    license: r!.license,
    topics: c.topics ? safeParseJsonArray(c.topics) : [],
    repoShape: c.repoShape as string | null,
    source: c.source,
    postedAt: c.postedAt?.toISOString() ?? null,
    pushedAt: r!.pushedAt?.toISOString() ?? null,
    whyShortlisted: c.whyShortlisted,
    cosine: c.cosine as number | null,
    promoted: false,
    dependencyMatch: c.depMatch,
    projectMatch: scopedProject?.slug ?? null,
  }));

  const feedOut: OutEntry[] = [];
  const feedSeen = new Set<string>();
  for (const c of feedFiltered) {
    const on = c.githubUrl ? extractOwnerName(c.githubUrl) : null;
    let repoId: number | null = null;
    if (on) {
      const r = await db
        .select({ id: schema.repos.id })
        .from(schema.repos)
        .where(and(eq(schema.repos.owner, on.owner), eq(schema.repos.name, on.name)))
        .get();
      repoId = r?.id ?? null;
    }
    if (repoId !== null && excludedRepoIds.has(repoId)) continue;
    const dedupKey = repoId !== null ? `r:${repoId}` : `${c.source}:${c.sourceItemId}`;
    if (feedSeen.has(dedupKey)) continue;
    feedSeen.add(dedupKey);
    const raw = safeParseRaw(c.rawJson);
    feedOut.push({
      candidateId: c.id,
      repoId,
      repo: on ? `${on.owner}/${on.name}` : (asString(raw?.specName) ?? asString(raw?.vendor) ?? c.source),
      title: asString(c.title) ?? (on ? `${on.owner}/${on.name}` : c.source),
      url: c.url,
      description: asString(raw?.notes) ?? asString(raw?.summary) ?? null,
      stars: null,
      language: null,
      license: null,
      topics: c.topics ? safeParseJsonArray(c.topics) : [],
      repoShape: null,
      source: c.source,
      postedAt: c.postedAt?.toISOString() ?? null,
      pushedAt: null,
      whyShortlisted: c.whyShortlisted,
      cosine: c.cosine as number | null,
      promoted: false,
      dependencyMatch: c.depMatch,
      projectMatch: scopedProject?.slug ?? null,
    });
  }

  let promotedOut: OutEntry[] = [];
  if (scopedProject && projectEmbedding) {
    const alreadyHave = new Set<number>(excludedRepoIds);
    for (const o of [...ownOut, ...feedOut]) if (o.repoId !== null) alreadyHave.add(o.repoId);
    const promos = await findSimilarProjectPromotions({
      userId: auth.userId,
      projectEmbedding,
      excludeRepoIds: alreadyHave,
    });
    promotedOut = promos.map((p) => ({
      candidateId: p.candidateId,
      repoId: p.repoId,
      repo: p.repo,
      title: p.repo,
      url: p.url,
      description: p.description,
      stars: p.stars,
      language: p.language,
      license: p.license,
      topics: p.topics,
      repoShape: p.repoShape,
      source: p.source,
      postedAt: p.postedAt,
      pushedAt: p.pushedAt,
      whyShortlisted: p.whyShortlisted,
      cosine: p.cosine as number | null,
      promoted: true,
      dependencyMatch: false,
      projectMatch: scopedProject?.slug ?? null,
    }));
  }

  const mergedSeen = new Set<number>();
  const candidatesOut = [...ownOut, ...feedOut, ...promotedOut]
    .sort((a, b) => {
      if (a.dependencyMatch !== b.dependencyMatch) return a.dependencyMatch ? -1 : 1;
      return (b.cosine ?? -1) - (a.cosine ?? -1);
    })
    .filter((e) => {
      if (e.repoId === null) return true;
      if (mergedSeen.has(e.repoId)) return false;
      mergedSeen.add(e.repoId);
      return true;
    })
    .slice(0, limit);

  let displayText: string | null = null;
  if (candidatesOut.length > 0 && scopedProject) {
    const top = candidatesOut[0];
    if (top.dependencyMatch) {
      const lead = top.source.startsWith("spec-watch:")
        ? `a standard your code implements just changed — ${top.title}`
        : top.source.startsWith("health-watch:")
        ? `an upstream you depend on needs attention — ${top.title}`
        : `a dependency you use just shipped — ${top.title}`;
      displayText = `By the way — ${lead}. ${candidatesOut.length} Replen candidate${candidatesOut.length === 1 ? "" : "s"} queued for this repo — want me to triage them?`;
    } else {
      const simStr = typeof top.cosine === "number" ? ` (~${Math.round(top.cosine * 100)}% match)` : "";
      const topDesc = top.description ? ` — ${top.description.slice(0, 80).replace(/\.$/, "")}` : "";
      displayText = `By the way — ${candidatesOut.length} Replen candidate${candidatesOut.length === 1 ? "" : "s"} queued for this repo. Top: \`${top.repo}\`${simStr}${topDesc}. Want me to triage them?`;
    }
  }

  return NextResponse.json(
    {
      filterMode,
      scopedTo: scopedProject ? `${scopedProject.slug} (${scopedProject.githubFullName})` : null,
      days,
      windowReason,
      minCosine: applyFloor ? MIN_COSINE : null,
      totalConsidered,
      afterEligibility,
      afterFilter,
      returned: candidatesOut.length,
      displayText,
      candidates: candidatesOut,
    },
    { headers: corsHeaders },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}

function extractOwnerName(url: string): { owner: string; name: string } | null {
  const m = url.match(/github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#]|$)/i);
  if (!m) return null;
  return { owner: m[1], name: m[2] };
}

function safeParseJsonArray(raw: string): string[] {
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function safeParseRaw(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}
