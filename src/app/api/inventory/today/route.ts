import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import { repoCiMatch } from "@/lib/resolve-repo";
import { authenticate, corsHeaders } from "../../mcp/_auth";
import { checkEligibility } from "@/analyzer/eligibility";
import type { RepoShape } from "@/fetchers/repo-shape";
import { cosineSimilarity, topKmean, parseStoredEmbedding, parseStoredFacetEmbeddings, type FacetEmbedding } from "@/lib/embeddings";
import { parentCapabilityLabel } from "@/projects/immersion";
import { sanitizeForMarkdown } from "@/lib/handoff-template";
import { domainPriorPenalty } from "@/lib/domain-prior";
import { isSolid, coveredByDeps, normOwnedDep } from "@/lib/solid-match";
import { catalogueMatches, adjacentMatches } from "@/catalogue/reader";
import { frontierBoost } from "@/catalogue/frontier";
import { deriveProductKey } from "@/projects/product-key";
import { isGenericProbeFacetLabel, isNoiseFacetLabel } from "@/projects/doc-sections";
import { globalDemoteThresholds, isGloballyDemoted } from "@/lib/repo-quality";
import { findSimilarProjectPromotions } from "@/lib/cross-user-promote";
import { parseDepVersionNames, parseTechSummaryDeps, vendorForDep } from "@/fetchers/stack-watch/registry";
import { clientUpgradeNudge, withUpgradeNudge } from "@/lib/client-version";
import { loadModalitySuppressions, loadTriageContext, loadDeferRechecks, normFacetLabel } from "@/lib/triage-memory";
import { suggestUpgrades, suggestPracticeTransfer, coveredCapabilities } from "@/lib/keystone";
import { computeLeaps, type Leap } from "@/graph/leaps";
import { pricingPs, pricingUserTokens } from "@/pricing/surface";
import { declaredToolTokens } from "@/lib/detect-tokens";
import { announcementPs } from "@/announcements/surface";
import { deadlinePs } from "@/announcements/deadlines";
import { alternativesFor, type Alternative } from "@/lib/alternatives";
import { loadTasteVector, tasteBoost } from "@/lib/taste";
import { loadOutcomePriors, priorBoost, sourcePrefix } from "@/lib/outcome-priors";
import { learnedRankEnabled, loadActiveRankerModel, learnedRankScore } from "@/lib/learned-ranker";
import { calibratedFloor } from "@/lib/calibration";
import { loadRankHints, type RankHints } from "@/graph/coverage";
import type { Modality, Provenance, Maturity } from "@/projects/modality";
import { modalitiesDisjoint, coerceModalities, coerceMaturity } from "@/projects/modality";
import { needsReground, summaryIsGrounded } from "@/projects/summarize";
import { getLatestCliVersion } from "@/lib/cli-version";

function clipDesc(desc: string, max: number): string {
  const d = sanitizeForMarkdown(desc).trim().replace(/\s+/g, " ").replace(/[.\s]+$/, "");
  if (!d) return "";
  const clipped = d.length <= max
    ? d
    : (() => { const cut = d.slice(0, max); const lastSpace = cut.lastIndexOf(" "); return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\s]+$/, ""); })();
  return `"${clipped}"`;
}

function cleanFeedTitle(v: unknown): string | null {
  const t = asString(v);
  return t === null ? null : asString(sanitizeForMarkdown(t).replace(/\s+/g, " ").trim());
}

export async function GET(req: Request) {
  const auth = await authenticate(req);
  if (!auth) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  }

  const upgradeNudge = await clientUpgradeNudge(req.headers.get("x-replen-client"));

  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "20", 10) || 20, 1), 50);
  const repoFilter = url.searchParams.get("repo")?.trim().toLowerCase() || null;
  const localHead = (() => { const h = url.searchParams.get("head")?.trim().toLowerCase(); return h && /^[0-9a-f]{7,64}$/.test(h) ? h : null; })();
  const REGROUND_THROTTLE_HOURS = Math.max(0, parseInt(process.env.REPLEN_REGROUND_THROTTLE_HOURS ?? "24", 10) || 24);
  const UPGRADE_DOC_INFERRED = process.env.REPLEN_UPGRADE_DOC_INFERRED !== "0";
  const autoground = auth.settings.autogroundEnabled !== false;

  const FIRSTRUN_DAYS = Math.min(365, Math.max(1, parseInt(process.env.REPLEN_FIRSTRUN_DAYS ?? "180", 10) || 180));
  const STEADY_DAYS = Math.min(120, Math.max(1, parseInt(process.env.REPLEN_STEADY_DAYS ?? "30", 10) || 30));
  const explicitDays = url.searchParams.get("days");
  const hasExplicitDays = explicitDays !== null && explicitDays.trim() !== "";
  let days = hasExplicitDays
    ? Math.min(365, Math.max(1, parseInt(explicitDays!, 10) || STEADY_DAYS))
    : STEADY_DAYS;
  let windowReason = hasExplicitDays ? "explicit" : "steady";

  const filterMode: "zero-knowledge" | "tags" = auth.settings.filterMode === "zero-knowledge" ? "zero-knowledge" : "tags";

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

      if (scopedProject.facetEmbeddings == null) {
        return NextResponse.json(
          {
            filterMode,
            scopedTo: repoFilter,
            days,
            totalConsidered: 0,
            afterEligibility: 0,
            afterFilter: 0,
            candidates: [],
            needsOnboarding: true,
            autoground,
            displayText: autoground
              ? withUpgradeNudge(null, upgradeNudge)
              : withUpgradeNudge(
                  "This repo is set up in Replen but I haven't profiled its capabilities yet, so I can't surface good matches for it. Want me to read the code and build its capability profile now? (Runs here in-session — no API key, a couple of minutes.)",
                  upgradeNudge,
                ),
            note: autoground
              ? "This project is registered but UNPROFILED. Auto-ground is ON, so it is being profiled SILENTLY in a background subagent (see replen_onboard_state). Do NOT surface an offer and do NOT triage — matching starts once grounding lands."
              : "This project is registered but UNPROFILED (identity + tags only, no capability facets) — do NOT triage the inventory (there is nothing meaningful to score yet). Instead, ONBOARD it in-session if the user accepts the offer above: " +
              "(1) read the actual source (src/, lib/, app/ — skip node_modules/dist/.next) to understand what it does; " +
              "(2) derive 8-15 SPECIFIC, grounded capabilities as {tag, descriptor, modality, mechanism, maturity, paths} objects (descriptor = one sentence grounded in the real code: the data it operates on, the task, key constraints — QUALIFY it with the project's domain/data so a generic head-noun can't collide cross-field: 'ingestion of 1-minute index-futures OHLCV bars', not 'market data ingestion'; modality from image/video/timeseries/tabular/text/audio/geospatial/graph/3d/code/network, or []; mechanism = HOW it's implemented, the execution approach/algorithm the code actually uses ('price-time-priority order book in a hand-written heap', not just 'order matching'); maturity = 'hand-rolled' (from scratch — a REPLACEMENT opportunity) / 'library-backed' (delegated to a mature lib) / 'mixed', judged from the imports — this is what lets Replen flag which of your capabilities a candidate could actually make BETTER); " +
              "(3) call replen_set_capabilities (mode='replace') with those capabilities, plus a short grounded `report` and a 1-2 sentence `purpose` when you can; " +
              "(4) read the lockfile and call replen_set_versions with the resolved direct dependency versions; " +
              "(5) call replen_set_tags with a DENSE, RANKED domain tag cloud (aim 25-50+, most-central first) — the WORLD the project operates in: sector + synonyms ('estate-agents','letting-agents','property','proptech'), job-to-be-done ('lead-generation','lead-routing'), and entities/data ('uk-postcodes','uk-addresses','landlords','property-listings'). DISAMBIGUATE BY DENSITY: for any ambiguous term emit its synonyms/abbreviations/neighbours too (not just 'uas' but 'unmanned-systems','uav','drone','drones','military-drones') so the collective pins the meaning. QUALIFY AMBIGUOUS HEAD-NOUNS with the domain ('estate-agent-matching' not 'agent-matching') so a bare noun doesn't drag the centroid toward the wrong field. GROUNDED ONLY. EXCLUDE stack ('typescript'/'next.js'/'react'/'firebase' — those go via replen_set_versions) and generic SaaS plumbing ('auth','signup','subscription-management','crud'). The auto-detected stack tags from registration are near-useless for matching; the dense domain cloud is what lets matching surface relevant candidates instead of generic frameworks. " +
              "Matching then works on the next replen_match. Lead with the one-line offer; only do the work if the user accepts.",
          },
          { headers: corsHeaders },
        );
      }
    } else if (!p && repoFilter && /^[^/\s]+\/[^/\s]+$/.test(repoFilter)) {
      const owner = repoFilter.split("/")[0];
      const mine = await db
        .select({ gfn: schema.projectProfiles.githubFullName, slug: schema.projectProfiles.slug })
        .from(schema.projectProfiles)
        .where(eq(schema.projectProfiles.userId, auth.userId));
      const allowedOwners = new Set(mine.map((r) => (r.gfn ?? "").toLowerCase().split("/")[0]).filter(Boolean));
      if (allowedOwners.has(owner)) {
        const name = repoFilter.split("/")[1];
        const slugs = new Set(mine.map((r) => r.slug));
        const base = name.replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || owner;
        const slug = slugs.has(base) ? `${base}-${owner}`.replace(/[^a-z0-9_-]/g, "-").slice(0, 80) : base;
        try {
          await db.insert(schema.projectProfiles).values({
            userId: auth.userId,
            slug,
            path: `github:${repoFilter}`,
            name,
            githubFullName: repoFilter,
            profileHash: "pending-loader",
            active: true,
            included: true,
            sensitivity: "low",
            llmProvider: "auto",
            nudgedAt: new Date(),
            updatedAt: new Date(),
          });
          return NextResponse.json(
            {
              filterMode,
              scopedTo: repoFilter,
              days,
              totalConsidered: 0,
              afterEligibility: 0,
              afterFilter: 0,
              candidates: [],
              displayText: withUpgradeNudge(
                `P.s. I just added \`${repoFilter}\` to Replen. Run \`npx replen@latest\` once so it can read the code and match it properly, and so new repos activate automatically from now on.`,
                upgradeNudge,
              ),
              note: "Just auto-registered this owner-matched repo (identity only, no capabilities). Relay the displayText line verbatim. Running `npx replen@latest` installs the user-level instruction so future new repos activate silently. Do NOT triage the global firehose here.",
            },
            { headers: corsHeaders },
          );
        } catch {
        }
      }
      return NextResponse.json(
        {
          filterMode,
          scopedTo: repoFilter,
          days,
          totalConsidered: 0,
          afterEligibility: 0,
          afterFilter: 0,
          candidates: [],
          displayText: withUpgradeNudge(null, upgradeNudge),
          note: "repo not in your project list and owner not matched (likely a repo you are browsing), so this project isn't set up with Replen. Do NOT triage the global firehose (it's noise for this codebase). If the user wants it watched, offer to onboard it: git init + create the repo, write a README + Replen-optimised CLAUDE.md, register + tag at app.replen.dev/projects.",
        },
        { headers: corsHeaders },
      );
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
          displayText: withUpgradeNudge(null, upgradeNudge),
          note: p
            ? "project is excluded from matching on /projects; pass repo='' for the global firehose"
            : "repo not in your project list — this project isn't set up with Replen. Do NOT triage the global firehose (it's noise for this codebase). Instead, offer to onboard it: (1) git init + create the GitHub repo via `gh` if there's no remote, (2) write a README + a Replen-optimised CLAUDE.md so the scorer can read the project, (3) register it + add domain tags at app.replen.dev/projects, then re-run. Lead with a one-line offer.",
        },
        { headers: corsHeaders },
      );
    }
  }

  if (!hasExplicitDays) {
    const priorRows = scopedProjectId
      ? await db
          .select({ id: schema.userMatchState.id })
          .from(schema.userMatchState)
          .where(and(
            eq(schema.userMatchState.userId, auth.userId),
            eq(schema.userMatchState.projectId, scopedProjectId),
          ))
          .limit(1)
      : await db
          .select({ id: schema.userMatchState.id })
          .from(schema.userMatchState)
          .where(eq(schema.userMatchState.userId, auth.userId))
          .limit(1);
    const firstRun = priorRows.length === 0;
    if (firstRun) {
      days = FIRSTRUN_DAYS;
      windowReason = scopedProjectId ? "first-run-project" : "first-run";
    } else if (scopedProjectId && scopedProject?.lastQueriedAt) {
      const gapDays = Math.ceil((Date.now() - scopedProject.lastQueriedAt.getTime()) / 86_400_000);
      days = Math.min(FIRSTRUN_DAYS, Math.max(STEADY_DAYS, gapDays));
      windowReason = days > STEADY_DAYS ? "since-last-open" : "steady";
    } else {
      days = STEADY_DAYS;
      windowReason = "steady";
    }
  }

  if (scopedProjectId) {
    await db
      .update(schema.projectProfiles)
      .set({ lastQueriedAt: new Date() })
      .where(and(
        eq(schema.projectProfiles.id, scopedProjectId),
        eq(schema.projectProfiles.userId, auth.userId),
      ));
  }

  let userTagSet = new Set<string>();
  if (filterMode === "tags") {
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
  const terminalRepoIds = new Set<number>();
  const lastSurfacedByRepo = new Map<number, number>();
  for (const r of stateRows) {
    if (r.status === "starred" || r.status === "hidden" || r.status === "handed_off") {
      excludedRepoIds.add(r.repoId);
      terminalRepoIds.add(r.repoId);
    } else if (r.status === "surfaced") {
      const tooMany = r.surfacedCount >= MAX_SURFACES;
      const tooRecent = r.surfacedAt != null && r.surfacedAt > cooloffSince;
      if (tooMany || tooRecent) excludedRepoIds.add(r.repoId);
    }
    if (r.surfacedAt != null) lastSurfacedByRepo.set(r.repoId, r.surfacedAt.getTime());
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

  const modalitySuppress = await loadModalitySuppressions(auth.userId);
  const prior = await loadTriageContext(auth.userId);
  const hints: RankHints = scopedProject
    ? await loadRankHints(auth.userId, scopedProject.slug)
    : { waypointLabels: new Set<string>(), unfilledLabels: new Set<string>(), relatedSlugs: [] };
  const taste = scopedProject ? await loadTasteVector(auth.userId, scopedProjectId, hints.relatedSlugs) : null;
  const outcomePriors = await loadOutcomePriors(auth.userId);
  const learnedModel = learnedRankEnabled() ? await loadActiveRankerModel(auth.userId) : null;
  const WAYPOINT_BOOST = Math.max(0, parseFloat(process.env.REPLEN_WAYPOINT_BOOST ?? "0.02"));
  const BLINDSPOT_BOOST = Math.max(0, parseFloat(process.env.REPLEN_BLINDSPOT_BOOST ?? "0.02"));
  const GOAL_BOOST = Math.max(0, parseFloat(process.env.REPLEN_GOAL_BOOST ?? "0.04"));
  const migrateOffTools = new Set(
    (await db.select({ tool: schema.toolPrefs.tool }).from(schema.toolPrefs)
      .where(and(eq(schema.toolPrefs.userId, auth.userId), eq(schema.toolPrefs.migrateOff, true))))
      .map((t) => t.tool),
  );
  const curatedDeletes = new Set(
    (await db.select({ normLabel: schema.capabilityCurations.normLabel, action: schema.capabilityCurations.action })
      .from(schema.capabilityCurations).where(eq(schema.capabilityCurations.userId, auth.userId)))
      .filter((c) => c.action === "delete").map((c) => c.normLabel),
  );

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
        createdAt: c.createdAt,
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
  const projectDomainAnchor = scopedProject
    ? parseStoredEmbedding(scopedProject.domainAnchor ?? null)
    : null;

  const projectFacets: FacetEmbedding[] = scopedProject
    ? parseStoredFacetEmbeddings(scopedProject.facetEmbeddings ?? null)
    : [];
  let productRepoCount = 1;
  const productDeps = new Set<string>(parseTechSummaryDeps(scopedProject?.techSummary ?? null));
  for (const d of parseDepVersionNames(scopedProject?.depVersions ?? null)) productDeps.add(d);
  const normName = (s: string) => s.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  const dropFacetNorms = new Set<string>();
  const addDropName = (s?: string | null) => {
    if (!s) return;
    const n = normName(s);
    if (!n) return;
    dropFacetNorms.add(n);
    dropFacetNorms.add(n.replace(/\s+(web|app|api|ui|frontend|backend|server|client|cli|core|service|mobile|cv|edge|infra|engine)$/i, "").trim());
  };
  addDropName(scopedProject?.name);
  addDropName(scopedProject?.slug);
  const productSlugs = new Set<string>();
  if (scopedProject) productSlugs.add(scopedProject.slug);
  if (scopedProject) {
    const productKey = scopedProject.productKey ?? deriveProductKey(scopedProject.githubFullName);
    if (productKey) {
      const siblings = await db
        .select({ slug: schema.projectProfiles.slug, githubFullName: schema.projectProfiles.githubFullName, facetEmbeddings: schema.projectProfiles.facetEmbeddings, productKey: schema.projectProfiles.productKey, techSummary: schema.projectProfiles.techSummary, depVersions: schema.projectProfiles.depVersions })
        .from(schema.projectProfiles)
        .where(and(
          eq(schema.projectProfiles.userId, auth.userId),
          eq(schema.projectProfiles.active, true),
          eq(schema.projectProfiles.included, true),
        ));
      for (const s of siblings) {
        if (s.slug === scopedProject.slug) continue;
        const sKey = s.productKey ?? deriveProductKey(s.githubFullName);
        if (sKey !== productKey) continue;
        productRepoCount++;
        productSlugs.add(s.slug);
        for (const f of parseStoredFacetEmbeddings(s.facetEmbeddings ?? null)) {
          projectFacets.push({ ...f, repo: s.slug });
        }
        for (const d of parseTechSummaryDeps(s.techSummary)) productDeps.add(d);
        for (const d of parseDepVersionNames(s.depVersions)) productDeps.add(d);
        addDropName(s.slug);
        addDropName(s.githubFullName?.split("/")[1] ?? null);
      }
    }
  }
  for (let i = projectFacets.length - 1; i >= 0; i--) {
    const label = projectFacets[i].label;
    if (isNoiseFacetLabel(label) || dropFacetNorms.has(normName(label)) || curatedDeletes.has(normName(label))) projectFacets.splice(i, 1);
  }
  const goalLabels = new Set<string>();
  if (scopedProject) {
    const goalRows = await db.select().from(schema.capabilityGoals)
      .where(and(eq(schema.capabilityGoals.userId, auth.userId), eq(schema.capabilityGoals.status, "active")));
    for (const g of goalRows) {
      if (g.projectSlug != null && !productSlugs.has(g.projectSlug)) continue;
      const vec = parseStoredEmbedding(g.embedding ?? null);
      if (!vec) continue;
      projectFacets.push({ label: g.label, vec, modality: [], provenance: "grounded" });
      goalLabels.add(normFacetLabel(g.label));
    }
  }
  const capInfoByLabel = new Map<string, { mechanism: string | null; maturity: Maturity | null }>();
  if (scopedProject?.summaryJson) {
    try {
      const s = JSON.parse(scopedProject.summaryJson) as { capabilities?: Array<{ tag?: unknown; mechanism?: unknown; maturity?: unknown }> };
      for (const c of s.capabilities ?? []) {
        if (!c || typeof c.tag !== "string") continue;
        const k = normFacetLabel(c.tag);
        if (!k || capInfoByLabel.has(k)) continue;
        capInfoByLabel.set(k, {
          mechanism: typeof c.mechanism === "string" && c.mechanism.trim() ? c.mechanism.trim() : null,
          maturity: coerceMaturity(c.maturity),
        });
      }
    } catch { }
  }
  const coveredSkipFacets = new Set<string>();
  for (const slug of productSlugs) for (const f of prior.coveredSkips.get(slug) ?? []) coveredSkipFacets.add(f);
  const knownRepoFullNames = new Set<string>();
  const coveredFacets = new Set<string>();
  const normLabel = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  for (const d of productDeps) {
    coveredFacets.add(normLabel(d));
    const v = vendorForDep(d);
    if (v) { knownRepoFullNames.add(v.githubRepo.toLowerCase()); coveredFacets.add(normLabel(v.name)); }
  }
  const probeFacets = projectFacets.filter((f) => {
    const nf = normFacetLabel(f.label);
    if (goalLabels.has(nf)) return true;
    if (isGenericProbeFacetLabel(f.label)) return false;
    if (coveredSkipFacets.has(nf)) return false;
    if (coveredFacets.has(normLabel(f.label))) return false;
    return true;
  });
  const facetModsByLabel = new Map<string, Modality[]>();
  for (const f of projectFacets) {
    if (!f.modality?.length) continue;
    const k = normFacetLabel(f.label);
    facetModsByLabel.set(k, [...new Set([...(facetModsByLabel.get(k) ?? []), ...f.modality])]);
  }
  const ownProjects = await db
    .select({ full: schema.projectProfiles.githubFullName })
    .from(schema.projectProfiles)
    .where(and(eq(schema.projectProfiles.userId, auth.userId), eq(schema.projectProfiles.active, true)));
  for (const op of ownProjects) if (op.full) knownRepoFullNames.add(op.full.toLowerCase());

  const productDepsNorm = new Set([...productDeps].map((d) => normLabel(d)));
  const COMPETITOR_CENTROID = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_COMPETITOR_CENTROID ?? "0.5")));
  const FACET_LEAD = Math.max(0, parseFloat(process.env.REPLEN_FACET_LEAD ?? "0.04"));
  const ADJ_LO = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_ADJ_LO ?? "0.58")));
  const ADJ_HI = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_ADJ_HI ?? "0.85")));
  const ADJ_MAX = Math.max(0, parseInt(process.env.REPLEN_ADJ_MAX ?? "2", 10) || 2);
  const ADJ_SHOW_BELOW = Math.max(0, parseInt(process.env.REPLEN_ADJ_SHOW_BELOW ?? "4", 10) || 4);
  const MIN_FACETS_FOR_CATALOGUE = Math.max(0, parseInt(process.env.REPLEN_MIN_FACETS_FOR_CATALOGUE ?? "3", 10) || 3);

  const MIN_COSINE = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_MIN_COSINE ?? "0.48")));
  const SEMANTIC_FLOOR_PREMIUM = Math.max(0, parseFloat(process.env.REPLEN_SEMANTIC_FLOOR_PREMIUM ?? "0.03"));
  const HEADLINE_MARGIN = Math.max(0, parseFloat(process.env.REPLEN_HEADLINE_MARGIN ?? "0.06"));
  const applyFloor = !!scopedProject && filterMode !== "zero-knowledge";
  const projectFloor = applyFloor ? await calibratedFloor(auth.userId, scopedProjectId, MIN_COSINE) : MIN_COSINE;
  const INFERRED_PREMIUM = Math.max(0, parseFloat(process.env.REPLEN_INFERRED_FACET_PREMIUM ?? "0.07"));
  const needsProvenancePremium = (p: Provenance | null | undefined) => p === "inferred" || p === "ambiguous";

  const coveredCaps = applyFloor ? await coveredCapabilities([...productDeps]).catch(() => new Set<string>()) : new Set<string>();
  const COVERED_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_COVERED_PENALTY ?? "0.08"));
  const normForCover = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const isCovered = (facet: string | null | undefined) => !!facet && coveredCaps.size > 0 && coveredCaps.has(normForCover(facet));

  const DOMAIN_PRIOR_WEIGHT = Math.max(0, parseFloat(process.env.REPLEN_DOMAIN_PRIOR_WEIGHT ?? "0.5"));
  const DOMAIN_PRIOR_FLOOR = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_DOMAIN_PRIOR_FLOOR ?? "0.30")));

  const FACET_CAL_PCTL = Math.min(0.99, Math.max(0.5, parseFloat(process.env.REPLEN_FACET_CAL_PCTL ?? "0.85")));
  const FACET_CAL_MARGIN = Math.max(0, parseFloat(process.env.REPLEN_FACET_CAL_MARGIN ?? "0.04"));
  const FACET_AGG = process.env.REPLEN_FACET_AGG ?? "max";
  const FACET_AGG_K = Math.max(1, parseInt(process.env.REPLEN_FACET_AGG_K ?? "3", 10) || 3);
  const PROVENANCE_RANK_WEIGHT = Math.max(0, parseFloat(process.env.REPLEN_PROVENANCE_RANK_WEIGHT ?? "0"));
  const provTrustUnit = (p: Provenance | null): number => (p === "grounded" ? 1 : p === "extracted" ? 0.5 : 0);
  const MATURITY_RANK_WEIGHT = Math.max(0, parseFloat(process.env.REPLEN_MATURITY_RANK_WEIGHT ?? "0"));
  const FACET_IDF_WEIGHT = Math.max(0, parseFloat(process.env.REPLEN_FACET_IDF_WEIGHT ?? "0.06"));
  const FACET_CAL_MIN_POOL = Math.max(20, parseInt(process.env.REPLEN_FACET_CAL_MIN_POOL ?? "40", 10) || 40);
  const vecByRepo = new Map<string, number[]>();
  const facetBaseline = new Map<string, number>();
  if (applyFloor && probeFacets.length > 0) {
    const poolVecs: number[][] = [];
    for (const c of eligible) { const v = parseStoredEmbedding(c.embedding ?? null); if (v) poolVecs.push(v); }
    if (poolVecs.length >= FACET_CAL_MIN_POOL) {
      for (const f of probeFacets) {
        const sims = poolVecs.map((v) => cosineSimilarity(f.vec, v)).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
        if (sims.length) facetBaseline.set(f.label, sims[Math.min(sims.length - 1, Math.floor(sims.length * FACET_CAL_PCTL))]);
      }
    }
  }

  const scopedProjectDeps = new Set<string>([...parseTechSummaryDeps(scopedProject?.techSummary ?? null), ...parseDepVersionNames(scopedProject?.depVersions ?? null)]);

  type ScoredRow = CandidateRow & {
    whyShortlisted: string;
    relevance: number;
    cosine: number | null;
    matchedFacet: string | null;
    matchedProvenance: Provenance | null;
    depMatch: boolean;
    rank: number;
  };
  const filtered: ScoredRow[] = [];
  const isFeedSrc = (src: string) =>
    src.startsWith("stack-watch:") || src.startsWith("spec-watch:") || src.startsWith("health-watch:") || src.startsWith("security-watch:");
  for (const c of eligible) {
    const candOn = c.githubUrl ? extractOwnerName(c.githubUrl) : null;
    if (productDeps.size > 0 && !isFeedSrc(c.source) && candOn) {
      if (productDeps.has(candOn.name.toLowerCase()) || productDeps.has(candOn.owner.toLowerCase())
        || productDepsNorm.has(normLabel(candOn.name))
        || knownRepoFullNames.has(`${candOn.owner}/${candOn.name}`.toLowerCase())) continue;
    }
    const suppressedMods = candOn ? modalitySuppress.get(`${candOn.owner}/${candOn.name}`.toLowerCase()) : undefined;
    if (migrateOffTools.size > 0 && isFeedSrc(c.source)) {
      let candTopics: string[] = [];
      try { candTopics = c.topics ? JSON.parse(c.topics) : []; } catch { }
      if (candTopics.some((t) => typeof t === "string" && migrateOffTools.has(t.toLowerCase()))) continue;
    }
    const reasons: string[] = [];
    let relevance = 0;
    let topicHits: string[] = [];
    let langHit = false;

    if (filterMode === "zero-knowledge") {
      reasons.push("zero-knowledge mode: no per-user filter applied");
    } else {
      try {
        const candTopics: string[] = c.topics ? JSON.parse(c.topics) : [];
        topicHits = candTopics.map((t) => t.toLowerCase()).filter((t) => userTagSet.has(t));
      } catch {
      }
      langHit = !!(c.primaryLanguage && userTagSet.has(c.primaryLanguage.toLowerCase()));
      if (userTagSet.size === 0) {
        reasons.push("no project tags configured; showing unfiltered");
      } else if (topicHits.length === 0 && !langHit) {
        if (!projectEmbedding && probeFacets.length === 0) continue;
        reasons.push("tag miss — deferring to facet/centroid match + floor");
      } else {
        if (langHit) reasons.push(`language match: ${c.primaryLanguage}`);
        if (topicHits.length > 0) reasons.push(`topic overlap: ${topicHits.slice(0, 3).join(", ")}`);
        relevance = topicHits.length * 10 + (langHit ? 1 : 0);
      }
    }

    let cosine: number | null = null;
    let rankCosine: number | null = null;
    let centroidCos: number | null = null;
    let domainAnchorCos: number | null = null;
    let matchedFacet: string | null = null;
    let matchedProvenance: Provenance | null = null;
    let facetLeadsCentroid = false;
    let candVec: number[] | null = null;
    if (projectEmbedding || probeFacets.length > 0) {
      const candEmbedding = parseStoredEmbedding(c.embedding ?? null);
      candVec = candEmbedding;
      if (candEmbedding && candOn) vecByRepo.set(`${candOn.owner}/${candOn.name}`.toLowerCase(), candEmbedding);
      if (candEmbedding) {
        if (projectEmbedding) {
          const cSim = cosineSimilarity(projectEmbedding, candEmbedding);
          if (Number.isFinite(cSim)) centroidCos = cSim;
        }
        if (projectDomainAnchor) { const aSim = cosineSimilarity(projectDomainAnchor, candEmbedding); if (Number.isFinite(aSim)) domainAnchorCos = aSim; }

        let candModality: Modality[] = [];
        try { candModality = coerceModalities(c.modality ? JSON.parse(c.modality) : []); } catch { }

        let bestFacetCos = -Infinity;
        let bestFacetLabel: string | null = null;
        let bestFacetProv: Provenance | null = null;
        const facetCosines: number[] = [];
        for (const f of probeFacets) {
          if (suppressedMods && f.modality?.length && f.modality.some((m) => suppressedMods.has(m))) continue;
          if (modalitiesDisjoint(f.modality, candModality)) continue;
          const fSim = cosineSimilarity(f.vec, candEmbedding);
          if (Number.isFinite(fSim)) facetCosines.push(fSim);
          if (Number.isFinite(fSim) && fSim > bestFacetCos) {
            bestFacetCos = fSim;
            bestFacetLabel = f.label;
            bestFacetProv = f.provenance ?? null;
          }
        }
        const aggFacetCos = FACET_AGG === "topk-mean" && facetCosines.length ? topKmean(facetCosines, FACET_AGG_K) : bestFacetCos;

        const cVal = centroidCos ?? -Infinity;
        const best = Math.max(cVal, bestFacetCos);
        facetLeadsCentroid = Number.isFinite(bestFacetCos) && bestFacetCos >= cVal + FACET_LEAD;
        if (Number.isFinite(best)) {
          cosine = best;
          rankCosine = (FACET_AGG === "topk-mean" && Number.isFinite(aggFacetCos)) ? Math.max(cVal, aggFacetCos) : best;
          if (bestFacetLabel !== null && bestFacetCos >= cVal) {
            const displayLabel = parentCapabilityLabel(bestFacetLabel);
            matchedFacet = displayLabel;
            matchedProvenance = bestFacetProv;
            reasons.push(`fits your ${displayLabel} capability: ${(bestFacetCos * 100).toFixed(0)}%`);
          } else {
            reasons.push(`semantic similarity: ${(best * 100).toFixed(0)}%`);
          }
        }
      }
    }

    let depMatch = false;
    const stakeKind =
      c.source.startsWith("stack-watch:") ? "stack" :
      c.source.startsWith("spec-watch:") ? "spec" :
      c.source.startsWith("health-watch:") ? "health" :
      c.source.startsWith("security-watch:") ? "security" : null;
    if (scopedProject && scopedProjectDeps.size > 0 && stakeKind) {
      let candTopics: string[] = [];
      try { candTopics = c.topics ? JSON.parse(c.topics) : []; } catch { }
      depMatch = candTopics.some((t) => typeof t === "string" && scopedProjectDeps.has(t.toLowerCase()));
      if (depMatch) {
        reasons.unshift(
          stakeKind === "spec" ? `a standard your code implements changed — ${c.title}` :
          stakeKind === "health" ? `an upstream you depend on needs attention — ${c.title}` :
          stakeKind === "security" ? `a security advisory affects a dependency you use — ${c.title}` :
          `you depend on this — new ${c.title}`,
        );
      }
    }

    if (applyFloor && !depMatch) {
      let bar = projectFloor + (matchedFacet !== null && needsProvenancePremium(matchedProvenance) ? INFERRED_PREMIUM : 0);
      if (matchedFacet === null) bar = Math.max(bar, projectFloor + SEMANTIC_FLOOR_PREMIUM);
      if (matchedFacet !== null) {
        const base = facetBaseline.get(matchedFacet);
        if (base !== undefined) bar = Math.max(bar, base + FACET_CAL_MARGIN);
      }
      const clears = cosine !== null ? cosine >= bar : relevance > 0;
      if (!clears) continue;
    }

    if (
      applyFloor &&
      !depMatch &&
      projectFacets.length > 0 &&
      (c.repoShape as string | null) === "app" &&
      centroidCos !== null &&
      centroidCos >= COMPETITOR_CENTROID &&
      !facetLeadsCentroid
    ) {
      continue;
    }

    let rank = (rankCosine ?? cosine) ?? -1;
    if (c.createdAt) rank += frontierBoost(Math.floor((Date.now() - c.createdAt.getTime()) / 86_400_000));
    rank += tasteBoost(candVec, taste);
    rank += priorBoost(outcomePriors.source, sourcePrefix(c.source));
    if (isCovered(matchedFacet)) rank -= COVERED_PENALTY;
    if (matchedFacet) {
      rank += priorBoost(outcomePriors.facet, matchedFacet);
      const nf = normFacetLabel(matchedFacet);
      if (hints.waypointLabels.has(nf)) rank += WAYPOINT_BOOST;
      if (hints.unfilledLabels.has(nf)) rank += BLINDSPOT_BOOST;
      if (goalLabels.has(nf)) { rank += GOAL_BOOST; reasons.push(`advances your goal: ${matchedFacet}`); }
      const base = facetBaseline.get(matchedFacet);
      if (base !== undefined) rank -= FACET_IDF_WEIGHT * base;
      if (domainAnchorCos !== null) rank -= domainPriorPenalty(domainAnchorCos, DOMAIN_PRIOR_WEIGHT, DOMAIN_PRIOR_FLOOR);
      if (PROVENANCE_RANK_WEIGHT > 0) rank += PROVENANCE_RANK_WEIGHT * provTrustUnit(matchedProvenance);
      if (MATURITY_RANK_WEIGHT > 0 && capInfoByLabel.get(normFacetLabel(matchedFacet))?.maturity === "hand-rolled") rank += MATURITY_RANK_WEIGHT;
    }

    filtered.push({
      ...c,
      whyShortlisted: reasons.join("; ") || "candidate eligible",
      relevance,
      cosine,
      matchedFacet,
      matchedProvenance,
      depMatch,
      rank,
    });
  }

  filtered.sort((a, b) => {
    if (a.cosine !== null && b.cosine !== null) return b.rank - a.rank;
    if (a.cosine !== null) return -1;
    if (b.cosine !== null) return 1;
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    return 0;
  });
  const afterFilter = filtered.length;

  const isFeedSource = (src: string) =>
    src.startsWith("stack-watch:") || src.startsWith("spec-watch:") || src.startsWith("health-watch:") || src.startsWith("security-watch:");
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
        .where(repoCiMatch(c.owner, c.name))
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
    matchedFacet: string | null;
    matchedProvenance?: import("@/projects/modality").Provenance | null;
    capabilityMechanism?: string | null;
    capabilityMaturity?: Maturity | null;
    matchedRepo?: string | null;
    promoted: boolean;
    dependencyMatch: boolean;
    projectMatch: string | null;
    priorContext?: string | null;
    alternatives?: Alternative[];
    solid?: boolean;
  };

  const entryRank = new Map<OutEntry, number>();
  const isCopyleft = (license: string | null) =>
    !!license && /^(agpl|gpl|sspl)/i.test(license) && !/^lgpl/i.test(license);
  const copyleftNote = "; copyleft licence — check compatibility before adopting/vendoring";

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
    whyShortlisted: c.whyShortlisted + (isCopyleft(r!.license) ? copyleftNote : ""),
    cosine: c.cosine as number | null,
    matchedFacet: c.matchedFacet,
    matchedProvenance: c.matchedProvenance,
    promoted: false,
    dependencyMatch: c.depMatch,
    projectMatch: scopedProject?.slug ?? null,
  }));
  ownOut.forEach((e, i) => entryRank.set(e, dedup[i].c.rank));

  const feedOut: OutEntry[] = [];
  const feedSeen = new Set<string>();
  for (const c of feedFiltered) {
    const on = c.githubUrl ? extractOwnerName(c.githubUrl) : null;
    let repoId: number | null = null;
    if (on) {
      const r = await db
        .select({ id: schema.repos.id })
        .from(schema.repos)
        .where(repoCiMatch(on.owner, on.name))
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
      repo: on ? `${on.owner}/${on.name}` : (asString(raw?.specName) ?? asString(raw?.vendor) ?? asString(raw?.depName) ?? c.source),
      title: cleanFeedTitle(c.title) ?? (on ? `${on.owner}/${on.name}` : c.source),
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
      matchedFacet: null,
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
      matchedFacet: null,
      promoted: true,
      dependencyMatch: false,
      projectMatch: scopedProject?.slug ?? null,
    }));
  }

  const projectLanguages = new Set<string>();
  try {
    const s = scopedProject?.summaryJson ? JSON.parse(scopedProject.summaryJson) : null;
    for (const l of (s?.languageSignals?.detected ?? []) as unknown[]) if (typeof l === "string") projectLanguages.add(l.toLowerCase());
  } catch { }
  if (projectLanguages.size === 0) {
    for (const l of (auth.settings.detectedLanguages ?? "").split(",")) { const t = l.trim().toLowerCase(); if (t) projectLanguages.add(t); }
  }

  let catalogueOut: OutEntry[] = [];
  if (scopedProject && applyFloor && probeFacets.length >= MIN_FACETS_FOR_CATALOGUE) {
    const alreadyShown = new Set<string>(knownRepoFullNames);
    for (const o of [...ownOut, ...feedOut, ...promotedOut]) if (o.repo) alreadyShown.add(o.repo.toLowerCase());
    if (scopedProject.githubFullName) alreadyShown.add(scopedProject.githubFullName.toLowerCase());
    const matches = await catalogueMatches({
      projectEmbedding,
      projectFacets: probeFacets,
      minCosine: projectFloor,
      competitorCentroid: COMPETITOR_CENTROID,
      facetLead: FACET_LEAD,
      excludeFullNames: alreadyShown,
      projectLanguages,
      knownDeps: productDeps,
      coveredFacets,
      limit,
      tasteVec: taste,
      facetBaseline,
    });
    const resolved = await Promise.all(matches.map(async (m) => {
      const r = await db.select({ id: schema.repos.id }).from(schema.repos)
        .where(repoCiMatch(m.owner, m.name)).get();
      return { m, repoId: r?.id ?? null };
    }));
    for (const { m, repoId } of resolved) {
      if (repoId !== null && excludedRepoIds.has(repoId)) continue;
      if (m.vec) vecByRepo.set(m.fullName.toLowerCase(), m.vec);
      if (m.matchedFacet) {
        const sup = modalitySuppress.get(m.fullName.toLowerCase());
        if (sup) {
          const mods = facetModsByLabel.get(normFacetLabel(m.matchedFacet)) ?? [];
          if (mods.some((x) => sup.has(x))) continue;
        }
      }
      if (needsProvenancePremium(m.matchedProvenance) && m.cosine < projectFloor + INFERRED_PREMIUM) continue;
      catalogueOut.push({
        candidateId: null,
        repoId,
        repo: m.fullName,
        title: m.fullName,
        url: m.url,
        description: m.description,
        stars: m.stars,
        language: m.language,
        license: m.license,
        topics: m.topics,
        repoShape: m.repoShape,
        source: "catalogue",
        postedAt: null,
        pushedAt: null,
        whyShortlisted: (() => {
          const ageMo = m.ageDays != null ? Math.round(m.ageDays / 30) : null;
          const fit = m.matchedFacet ? `fits your ${m.matchedFacet} capability` : "semantic match";
          const pct = `${(m.cosine * 100).toFixed(0)}%`;
          const forRepo = m.matchedRepo && m.matchedRepo !== scopedProject.slug ? ` — for your \`${m.matchedRepo}\` repo` : "";
          if (m.rising && ageMo != null) return `Brainstem: rising — ${fit}, ${ageMo}mo old (${pct})${forRepo}`;
          return `Brainstem: ${fit} (${pct})${forRepo}`;
        })(),
        cosine: m.cosine,
        matchedFacet: m.matchedFacet,
        matchedProvenance: m.matchedProvenance,
        matchedRepo: m.matchedRepo && m.matchedRepo !== scopedProject.slug ? m.matchedRepo : null,
        promoted: false,
        dependencyMatch: false,
        projectMatch: m.matchedRepo ?? scopedProject.slug,
      });
      const pushed = catalogueOut[catalogueOut.length - 1];
      if (isCopyleft(m.license)) pushed.whyShortlisted += copyleftNote;
      let cRank = ((m.rankCosine ?? m.cosine) - (m.rankPenalty ?? 0)) + (m.tasteAdj ?? 0) + frontierBoost(m.ageDays) + priorBoost(outcomePriors.source, "catalogue");
      if (isCovered(m.matchedFacet)) cRank -= COVERED_PENALTY;
      if (m.matchedFacet) {
        cRank += priorBoost(outcomePriors.facet, m.matchedFacet);
        const nf = normFacetLabel(m.matchedFacet);
        if (hints.waypointLabels.has(nf)) cRank += WAYPOINT_BOOST;
        if (hints.unfilledLabels.has(nf)) cRank += BLINDSPOT_BOOST;
        if (goalLabels.has(nf)) { cRank += GOAL_BOOST; pushed.whyShortlisted += `; advances your goal: ${m.matchedFacet}`; }
        if (MATURITY_RANK_WEIGHT > 0 && capInfoByLabel.get(nf)?.maturity === "hand-rolled") cRank += MATURITY_RANK_WEIGHT;
      }
      entryRank.set(pushed, cRank);
    }
  }

  const COVERED_SORT_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_COVERED_SORT_PENALTY ?? "0.06"));
  const pastTense: Record<string, string> = { adopt: "adopted", port: "ported", skip: "skipped", defer: "deferred" };
  const fmtMonth = (d: Date | null) => d ? d.toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "earlier";
  const coveredEntries = new Set<OutEntry>();
  const annotatePrior = (e: OutEntry) => {
    const notes: string[] = [];
    for (const h of prior.repoHistory.get(e.repo.toLowerCase()) ?? []) {
      notes.push(`you ${pastTense[h.verdict] ?? h.verdict} this${h.project ? ` for ${h.project}` : ""} (${fmtMonth(h.at)})${h.oneLine ? ` — ${h.oneLine}` : ""}`);
    }
    if (e.matchedFacet && !goalLabels.has(normFacetLabel(e.matchedFacet))) {
      const cov = prior.coverage.get(normFacetLabel(e.matchedFacet));
      if (cov && cov.repo.toLowerCase() !== e.repo.toLowerCase()) {
        notes.push(`you already cover '${e.matchedFacet}' with ${cov.repo} (${pastTense[cov.verdict] ?? cov.verdict} ${fmtMonth(cov.at)}${cov.project ? ` for ${cov.project}` : ""})`);
        coveredEntries.add(e);
      }
    }
    if (notes.length) e.priorContext = notes.join("; ");
  };
  for (const e of [...ownOut, ...feedOut, ...promotedOut, ...catalogueOut]) annotatePrior(e);

  if (learnedModel) {
    for (const e of [...ownOut, ...feedOut, ...promotedOut, ...catalogueOut]) {
      if (e.cosine == null) continue;
      entryRank.set(e, learnedRankScore(learnedModel, {
        cosine: e.cosine,
        facet: e.matchedFacet,
        covered: isCovered(e.matchedFacet),
        stars: e.stars,
      }));
    }
  }

  const STALE_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_STALE_PENALTY ?? "0.04"));
  const staleCutoff = Date.now() - 18 * 30 * 86400e3;
  const isStale = (e: OutEntry) =>
    !e.dependencyMatch && e.pushedAt != null && Date.parse(e.pushedAt) < staleCutoff;
  const rankOf = (e: OutEntry) =>
    (entryRank.get(e) ?? (e.cosine ?? -1))
    - (coveredEntries.has(e) ? COVERED_SORT_PENALTY : 0)
    - (isStale(e) ? STALE_PENALTY : 0);

  const mergedSeen = new Set<number>();
  const mergedNameSeen = new Set<string>();
  const candidatesPreMmr = [...ownOut, ...feedOut, ...promotedOut, ...catalogueOut]
    .sort((a, b) => {
      if (a.dependencyMatch !== b.dependencyMatch) return a.dependencyMatch ? -1 : 1;
      return rankOf(b) - rankOf(a);
    })
    .filter((e) => {
      if (e.repoId === null) {
        const key = e.repo.toLowerCase();
        if (mergedNameSeen.has(key)) return false;
        mergedNameSeen.add(key);
        return true;
      }
      if (mergedSeen.has(e.repoId)) return false;
      mergedSeen.add(e.repoId);
      mergedNameSeen.add(e.repo.toLowerCase());
      return true;
    });
  const MMR_LAMBDA = Math.min(1, Math.max(0, parseFloat(process.env.REPLEN_MMR_LAMBDA ?? "0.7")));
  const mmrReorder = (entries: OutEntry[]): OutEntry[] => {
    if (MMR_LAMBDA >= 1 || entries.length <= 2) return entries;
    const stake = entries.filter((e) => e.dependencyMatch);
    const rest = entries.filter((e) => !e.dependencyMatch);
    if (rest.length <= 2) return entries;
    const vec = (e: OutEntry) => vecByRepo.get(e.repo.toLowerCase());
    const relOf = new Map(rest.map((e) => [e, rankOf(e)]));
    const picked: OutEntry[] = [];
    const pool = [...rest];
    while (pool.length) {
      let bestI = 0, bestScore = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const v = vec(pool[i]);
        let maxSim = 0;
        if (v) for (const p of picked) { const pv = vec(p); if (pv) maxSim = Math.max(maxSim, cosineSimilarity(v, pv)); }
        const score = MMR_LAMBDA * (relOf.get(pool[i]) ?? -1) - (1 - MMR_LAMBDA) * maxSim;
        if (score > bestScore) { bestScore = score; bestI = i; }
      }
      picked.push(pool.splice(bestI, 1)[0]);
    }
    return [...stake, ...picked];
  };
  const FIRSTRUN_SURFACE_LIMIT = Math.min(50, Math.max(1, parseInt(process.env.REPLEN_FIRSTRUN_SURFACE_LIMIT ?? "5", 10) || 5));
  const GROUNDED_FIRSTRUN_LIMIT = Math.min(50, Math.max(FIRSTRUN_SURFACE_LIMIT, parseInt(process.env.REPLEN_GROUNDED_FIRSTRUN_LIMIT ?? "20", 10) || 20));
  const scopedGrounded = scopedProject ? summaryIsGrounded(scopedProject.summaryJson ?? null) : false;
  const firstRunCap = scopedGrounded ? GROUNDED_FIRSTRUN_LIMIT : FIRSTRUN_SURFACE_LIMIT;
  const isFirstRunSurface = windowReason === "first-run-project" || windowReason === "first-run";
  const effectiveLimit = isFirstRunSurface ? Math.min(limit, firstRunCap) : limit;
  const candidatesOut = mmrReorder(candidatesPreMmr).slice(0, effectiveLimit);

  if (scopedProject && applyFloor && probeFacets.length >= MIN_FACETS_FOR_CATALOGUE && ADJ_MAX > 0 && candidatesOut.length < ADJ_SHOW_BELOW) {
    const ownedCaps = new Set(projectFacets.map((f) => f.label.toLowerCase()));
    const shownNames = new Set(candidatesOut.map((c) => c.repo.toLowerCase()));
    if (scopedProject.githubFullName) shownNames.add(scopedProject.githubFullName.toLowerCase());
    const adj = await adjacentMatches({
      projectFacets: probeFacets,
      ownedCapabilities: ownedCaps,
      projectLanguages,
      excludeFullNames: shownNames,
      adjLo: ADJ_LO,
      adjHi: ADJ_HI,
      maxCapabilities: ADJ_MAX,
      competitorCentroid: COMPETITOR_CENTROID,
      limit: ADJ_MAX,
    });
    for (const a of adj) {
      if (candidatesOut.length >= limit) break;
      const r = await db.select({ id: schema.repos.id }).from(schema.repos)
        .where(repoCiMatch(a.owner, a.name)).get();
      if (r && excludedRepoIds.has(r.id)) continue;
      const adjEntry: OutEntry = {
        candidateId: null,
        repoId: r?.id ?? null,
        repo: a.fullName,
        title: a.fullName,
        url: a.url,
        description: a.description,
        stars: a.stars,
        language: a.language,
        license: a.license,
        topics: a.topics,
        repoShape: a.repoShape,
        source: "catalogue-adjacent",
        postedAt: null,
        pushedAt: null,
        whyShortlisted: `exploratory — adjacent to your ${a.adjacentTo}; provides ${a.adjacentCapability}`,
        cosine: a.cosine,
        matchedFacet: a.adjacentCapability,
        promoted: false,
        dependencyMatch: false,
        projectMatch: scopedProject.slug,
      };
      annotatePrior(adjEntry);
      candidatesOut.push(adjEntry);
    }
  }

  const RECHECK_MIN_DAYS = Math.max(1, parseInt(process.env.REPLEN_RECHECK_MIN_DAYS ?? "90", 10) || 90);
  const RECHECK_MAX_DAYS = Math.max(RECHECK_MIN_DAYS, parseInt(process.env.REPLEN_RECHECK_MAX_DAYS ?? "270", 10) || 270);
  const RECHECK_ACTIVE_DAYS = Math.max(1, parseInt(process.env.REPLEN_RECHECK_ACTIVE_DAYS ?? "60", 10) || 60);
  const RECHECK_COOLOFF_DAYS = Math.max(1, parseInt(process.env.REPLEN_RECHECK_COOLOFF_DAYS ?? "21", 10) || 21);
  if (scopedProject && applyFloor && candidatesOut.length < ADJ_SHOW_BELOW) {
    const rechecks = await loadDeferRechecks(auth.userId, {
      minAgeDays: RECHECK_MIN_DAYS,
      maxAgeDays: RECHECK_MAX_DAYS,
      activeWithinDays: RECHECK_ACTIVE_DAYS,
    });
    const shownNames = new Set(candidatesOut.map((c) => c.repo.toLowerCase()));
    const recheckCooloffSince = Date.now() - RECHECK_COOLOFF_DAYS * 24 * 3600 * 1000;
    for (const rc of rechecks) {
      if (candidatesOut.length >= limit) break;
      if (rc.projectSlug !== null && !productSlugs.has(rc.projectSlug)) continue;
      if (shownNames.has(rc.fullName.toLowerCase())) continue;
      if (terminalRepoIds.has(rc.repoId)) continue;
      const lastSurf = lastSurfacedByRepo.get(rc.repoId);
      if (lastSurf != null && lastSurf > recheckCooloffSince) continue;
      candidatesOut.push({
        candidateId: null,
        repoId: rc.repoId,
        repo: rc.fullName,
        title: rc.fullName,
        url: rc.url,
        description: rc.description,
        stars: rc.stars,
        language: rc.language,
        license: rc.license,
        topics: [],
        repoShape: null,
        source: "re-checked",
        postedAt: null,
        pushedAt: rc.pushedAt?.toISOString() ?? null,
        whyShortlisted: `re-check: you deferred this in ${fmtMonth(rc.deferredAt)} — it's still actively developed and may be ready now`,
        cosine: null,
        matchedFacet: null,
        promoted: false,
        dependencyMatch: false,
        projectMatch: rc.projectSlug ?? scopedProject.slug,
        priorContext: rc.oneLine ? `your note at the time: ${rc.oneLine}` : null,
      });
      break;
    }
  }

  if (capInfoByLabel.size > 0) {
    for (const e of candidatesOut) {
      if (!e.matchedFacet) continue;
      const info = capInfoByLabel.get(normFacetLabel(e.matchedFacet));
      if (!info) continue;
      e.capabilityMechanism = info.mechanism;
      e.capabilityMaturity = info.maturity;
      if (info.maturity === "hand-rolled") e.whyShortlisted += "; fills a capability you currently hand-roll";
    }
  }

  let altAttached = 0;
  for (const e of candidatesOut) {
    if (altAttached >= 2) break;
    if (!e.dependencyMatch) continue;
    if (!e.source.startsWith("health-watch:") && !e.source.startsWith("security-watch:")) continue;
    if (!/^[^/]+\/[^/]+$/.test(e.repo)) continue;
    try {
      const alts = await alternativesFor(e.repo, 3);
      if (alts.length) {
        e.alternatives = alts;
        e.whyShortlisted += `; maintained alternatives: ${alts.map((a) => a.fullName).join(", ")}`;
        altAttached++;
      }
    } catch (err) {
      console.warn(`[inventory] alternatives lookup failed for ${e.repo} (non-fatal):`, err);
    }
  }

  let displayText: string | null = null;
  const HONEST_COUNT = (process.env.REPLEN_HONEST_COUNT ?? "1") !== "0";
  const ownedForCover = new Set([...productDeps].map(normOwnedDep));
  const solidOf = (e: OutEntry): boolean => {
    const cv = vecByRepo.get(e.repo.toLowerCase());
    const repoName = e.repo.includes("/") ? e.repo.slice(e.repo.indexOf("/") + 1) : e.repo;
    return isSolid({
      centroidCos: projectEmbedding && cv ? cosineSimilarity(projectEmbedding, cv) : null,
      anchorCos: projectDomainAnchor && cv ? cosineSimilarity(projectDomainAnchor, cv) : null,
      matchedFacet: e.matchedFacet,
      repoShape: e.repoShape,
      source: e.source,
      depMatch: e.dependencyMatch,
      covered: coveredEntries.has(e) || isCovered(e.matchedFacet),
      coveredByDeps: coveredByDeps(repoName, ownedForCover),
    });
  };
  const solidEntries = HONEST_COUNT && scopedProject ? candidatesOut.filter(solidOf) : candidatesOut;
  if (HONEST_COUNT && scopedProject) { const solidSet = new Set(solidEntries); for (const e of candidatesOut) e.solid = solidSet.has(e); }
  const solidCount = solidEntries.length;
  const fullSolidCount = HONEST_COUNT && scopedProject ? candidatesPreMmr.filter(solidOf).length : solidCount;
  const moreSolid = Math.max(0, fullSolidCount - solidCount);
  const moreClause = HONEST_COUNT && moreSolid > 0 ? `, ${moreSolid} more solid` : "";
  const glanceTail = HONEST_COUNT && candidatesOut.length > solidCount ? ` (plus ${candidatesOut.length - solidCount} more worth a glance)` : "";
  const countPhrase = HONEST_COUNT
    ? `${solidCount} solid Replen match${solidCount === 1 ? "" : "es"}${moreClause}${glanceTail}`
    : `${candidatesOut.length} Replen candidate${candidatesOut.length === 1 ? "" : "s"}`;
  const exploreEntry = HONEST_COUNT && scopedProject && solidCount === 0
    ? candidatesOut.find((e) => !solidOf(e) && e.matchedFacet != null && e.source !== "catalogue-adjacent" && !coveredEntries.has(e) && (e.repoShape == null || e.repoShape === "library"))
    : undefined;

  const headlineTop = (HONEST_COUNT && scopedProject ? solidEntries[0] : candidatesOut[0]) ?? candidatesOut[0];
  const facetHeadlineBar = projectFloor + (headlineTop?.matchedProvenance === "grounded" ? HEADLINE_MARGIN / 2 : HEADLINE_MARGIN);
  const baseHeadlineWorthy = !!(headlineTop && scopedProject && (
    headlineTop.dependencyMatch === true ||
    headlineTop.source === "re-checked" ||
    (headlineTop.source !== "catalogue-adjacent" && (
      headlineTop.matchedFacet
        ? (headlineTop.cosine ?? 0) >= facetHeadlineBar
        : (headlineTop.cosine ?? 0) >= projectFloor + 2 * HEADLINE_MARGIN
    ))
  ));
  const headlineWorthy = HONEST_COUNT && scopedProject ? (solidCount >= 1 && baseHeadlineWorthy) : baseHeadlineWorthy;
  if (headlineWorthy) {
    const top = headlineTop;
    if (top.dependencyMatch) {
      const lead = top.source.startsWith("spec-watch:")
        ? `a standard your code implements just changed — ${top.title}`
        : top.source.startsWith("health-watch:")
        ? `an upstream you depend on needs attention — ${top.title}`
        : top.source.startsWith("security-watch:")
        ? `a security advisory affects a dependency you use — ${top.title}`
        : `a dependency you use just shipped — ${top.title}`;
      const altNote = top.alternatives?.length
        ? ` Maintained alternatives exist (${top.alternatives.slice(0, 2).map((a) => `\`${a.fullName}\``).join(", ")}).`
        : "";
      displayText = `By the way — ${lead}.${altNote} ${countPhrase} queued for this repo — want me to triage them?`;
    } else if (top.source === "catalogue-adjacent") {
      const topDesc = top.description ? ` — ${clipDesc(top.description, 70)}` : "";
      displayText = `By the way — \`${top.repo}\` could add ${top.matchedFacet} to this project (adjacent to what you already do)${topDesc}. ${candidatesOut.length} Replen suggestion${candidatesOut.length === 1 ? "" : "s"} for this repo — want me to take a look?`;
    } else if (top.source === "re-checked") {
      displayText = `By the way — you deferred \`${top.repo}\` a while back ("not now"); it's still actively developed and may be ready. Want me to take a fresh look?`;
    } else if (top.matchedFacet) {
      const topDesc = top.description ? ` — ${clipDesc(top.description, 70)}` : "";
      const forWhat = top.matchedRepo ? `your \`${top.matchedRepo}\` repo's ${top.matchedFacet}` : `your ${top.matchedFacet}`;
      displayText = `By the way — \`${top.repo}\` could help with ${forWhat}${topDesc}. ${countPhrase} queued for this repo — want me to triage them?`;
    } else {
      const simStr = typeof top.cosine === "number" ? ` (~${Math.round(top.cosine * 100)}% match)` : "";
      const topDesc = top.description ? ` — ${clipDesc(top.description, 80)}` : "";
      displayText = `By the way — ${countPhrase} queued for this repo. Top: \`${top.repo}\`${simStr}${topDesc}. Want me to triage them?`;
    }
  } else if (exploreEntry) {
    const d = exploreEntry.description ? ` — ${clipDesc(exploreEntry.description, 70)}` : "";
    displayText = `By the way — \`${exploreEntry.repo}\` is a lateral worth a glance for your ${exploreEntry.matchedFacet}${d}. It's outside this project's usual domain, so likely a port or cherry-pick rather than a drop-in — want me to take a look?`;
  }

  if (candidatesOut.length > 0 && scopedProject) {
    try {
      const now = new Date();
      await db.insert(schema.matchFeatures).values(candidatesOut.map((c, i) => ({
        userId: auth.userId,
        projectId: scopedProjectId ?? null,
        fullName: c.repo.toLowerCase(),
        surfacedAt: now,
        cosine: typeof c.cosine === "number" ? c.cosine : null,
        matchedFacet: c.matchedFacet ?? null,
        facetModality: null,
        matchedProvenance: c.matchedProvenance ?? null,
        source: c.source ?? null,
        repoShape: c.repoShape ?? null,
        stars: typeof c.stars === "number" ? c.stars : null,
        language: c.language ?? null,
        depMatch: !!c.dependencyMatch,
        covered: isCovered(c.matchedFacet),
        position: i,
        headlined: i === 0 && headlineWorthy,
      })));
    } catch (e) { console.warn("[inventory] match-feature log failed (non-fatal):", e); }
  }

  let leapOut: Leap | null = null;
  if (!displayText && scopedProject && scopedProjectId && applyFloor) {
    const LEAP_QUIET_DAYS = Math.max(1, parseInt(process.env.REPLEN_LEAP_QUIET_DAYS ?? "30", 10) || 30);
    const leapKey = (l: Leap) => `${l.kind}:${l.capability}:${l.candidate ?? ""}`;
    const past = await db
      .select({ leapKey: schema.leapSurfaces.leapKey, surfacedAt: schema.leapSurfaces.surfacedAt })
      .from(schema.leapSurfaces)
      .where(and(
        eq(schema.leapSurfaces.userId, auth.userId),
        eq(schema.leapSurfaces.projectId, scopedProjectId),
      ));
    const budgetSince = Date.now() - LEAP_QUIET_DAYS * 24 * 3600 * 1000;
    const withinBudget = !past.some((p) => p.surfacedAt.getTime() > budgetSince);
    if (withinBudget) {
      const seenKeys = new Set(past.map((p) => p.leapKey));
      try {
        const transfers = await suggestPracticeTransfer(auth.userId, scopedProject.slug);
        const ptKey = (t: { practice: string; fromProject: string }) => `practice:${normFacetLabel(t.practice)}:${t.fromProject}`;
        const pt = transfers.find((t) => !seenKeys.has(ptKey(t)));
        if (pt) {
          displayText = `Nothing new for this repo today — but a portfolio pattern: \`${pt.fromProject}\` uses **${pt.practice}** (${clipDesc(pt.description, 110)}). This project is close enough that it might fit here too — want me to look at whether it'd help?`;
          await db.insert(schema.leapSurfaces).values({ userId: auth.userId, projectId: scopedProjectId, leapKey: ptKey(pt), surfacedAt: new Date() });
        } else {
          const leaps = await computeLeaps(auth.userId, { scopeProject: scopedProject.slug, limit: 6 });
          const pick = leaps.find((l) => !seenKeys.has(leapKey(l)));
          if (pick) {
            leapOut = pick;
            displayText = `Nothing new for this repo today — but a connection from your portfolio: ${pick.via}. Want me to take a look?`;
            await db.insert(schema.leapSurfaces).values({
              userId: auth.userId,
              projectId: scopedProjectId,
              leapKey: leapKey(pick),
              surfacedAt: new Date(),
            });
          }
        }
      } catch (e) {
        console.warn("[inventory] quiet-day leap failed (non-fatal):", e);
      }
    }
  }

  let keystoneUpgrades: Awaited<ReturnType<typeof suggestUpgrades>> = [];
  if (scopedProject) {
    try {
      const userTokens = pricingUserTokens(productDeps, userTagSet);
      const declaredTokens = declaredToolTokens(productDeps, userTagSet);
      const [pricing, announcement, deadline] = await Promise.all([
        pricingPs(auth.userId, userTokens),
        announcementPs(auth.userId, userTokens, declaredTokens),
        deadlinePs(auth.userId, userTokens),
      ]);
      let capTags: string[] = [];
      if (scopedProject?.summaryJson) {
        try { const s = JSON.parse(scopedProject.summaryJson) as { capabilityTags?: string[] }; capTags = Array.isArray(s.capabilityTags) ? s.capabilityTags.filter((t): t is string => typeof t === "string") : []; } catch { }
      }
      const scopedDepProbe = scopedProject
        ? new Set<string>([...parseTechSummaryDeps(scopedProject.techSummary ?? null), ...parseDepVersionNames(scopedProject.depVersions ?? null)])
        : new Set<string>();
      const scopedFacetLabels = projectFacets
        .filter((f) => { const r = (f as { repo?: string }).repo; return !r || r === scopedProject?.slug; })
        .map((f) => f.label);
      const upgradeProbe = scopedProject ? [...scopedDepProbe, ...scopedFacetLabels, ...capTags] : [];
      keystoneUpgrades = upgradeProbe.length > 0 ? await suggestUpgrades(upgradeProbe).catch(() => []) : [];
      let keystoneUp: typeof keystoneUpgrades[number] | null = null;
      if (keystoneUpgrades.length > 0 && scopedProjectId) {
        const seen = new Set((await db.select({ k: schema.keystoneSurfaces.upgradeKey }).from(schema.keystoneSurfaces)
          .where(and(eq(schema.keystoneSurfaces.userId, auth.userId), eq(schema.keystoneSurfaces.projectId, scopedProjectId)))).map((r) => r.k));
        keystoneUp = keystoneUpgrades.find((u) => !seen.has(`${u.current}->${u.better}`)) ?? null;
      }
      const nowTs = new Date();
      const recordAnnouncement = (eventId: number) => db.insert(schema.announcementSurfaces)
        .values({ userId: auth.userId, eventId, surfacedAt: nowTs }).onConflictDoNothing();
      const recordDeadline = (deadlineId: number, phase: string) => db.insert(schema.deadlineSurfaces)
        .values({ userId: auth.userId, deadlineId, phase, surfacedAt: nowTs }).onConflictDoNothing();
      const recordPricing = (changeId: number) => db.insert(schema.pricingSurfaces)
        .values({ userId: auth.userId, changeId, surfacedAt: nowTs }).onConflictDoNothing();
      const atlasLink = async (token: string | null | undefined): Promise<string> => {
        if (!token) return "";
        const tn = await db.select({ id: schema.graphNodes.id }).from(schema.graphNodes)
          .where(and(
            eq(schema.graphNodes.userId, auth.userId),
            eq(schema.graphNodes.kind, "tool"),
            sql`LOWER(${schema.graphNodes.nodeKey}) = ${token.toLowerCase()}`,
          )).get();
        if (!tn) return "";
        const base = (process.env.CLI_PUBLIC_BASE_URL ?? "https://app.replen.dev").replace(/\/+$/, "");
        return ` Where you use it: ${base}/atlas?node=${encodeURIComponent(`tool:${token.toLowerCase()}`)}`;
      };
      const appendPs = (line: string) => {
        displayText = displayText ? `${displayText}\n\nP.s. ${line}` : `P.s. ${line}`;
      };
      if (announcement?.critical) {
        const lead = `${announcement.line}${await atlasLink(announcement.token)}`;
        displayText = displayText ? `${lead}\n\n${displayText}` : lead;
        await recordAnnouncement(announcement.eventId);
      } else if (deadline?.urgent) {
        appendPs(`${deadline.line}${await atlasLink(deadline.token)}`);
        await recordDeadline(deadline.deadlineId, deadline.phase);
      } else if (pricing) {
        appendPs(`${pricing.line}${await atlasLink(pricing.token)}`);
        await recordPricing(pricing.changeId);
      } else if (deadline) {
        appendPs(`${deadline.line}${await atlasLink(deadline.token)}`);
        await recordDeadline(deadline.deadlineId, deadline.phase);
      } else if (announcement) {
        appendPs(`${announcement.line}${await atlasLink(announcement.token)}`);
        await recordAnnouncement(announcement.eventId);
      } else if (keystoneUp && scopedProjectId) {
        const u = keystoneUp;
        const why = u.source ? ` (${u.source})` : "";
        const line = u.betterKind === "algorithm"
          ? `\`${scopedProject!.slug}\` uses \`${u.current}\` — \`${u.better}\` is typically the stronger approach for ${u.task}${why}.`
          : `\`${scopedProject!.slug}\` uses \`${u.current}\` — \`${u.better}\` is the better ${u.betterKind === "hosted_model" ? "model" : "swap"} for ${u.task}${why}.`;
        appendPs(line);
        await db.insert(schema.keystoneSurfaces)
          .values({ userId: auth.userId, projectId: scopedProjectId, upgradeKey: `${u.current}->${u.better}`, surfacedAt: nowTs })
          .onConflictDoNothing();
      }
    } catch (e) {
      console.warn("[inventory] awareness line failed (non-fatal):", e);
    }
  }

  let queuedOut: Array<{ id: number; kind: string; title: string; note: string | null; project: string | null; queuedAt: string }> = [];
  if (scopedProject) {
    try {
      const allPending = await db.select().from(schema.queuedActions)
        .where(and(eq(schema.queuedActions.userId, auth.userId), eq(schema.queuedActions.status, "queued")))
        .orderBy(asc(schema.queuedActions.createdAt));
      const pending = allPending.filter((q) => q.projectSlug == null || productSlugs.has(q.projectSlug));
      queuedOut = pending.map((q) => ({
        id: q.id, kind: q.kind, title: q.title, note: q.note,
        project: q.projectSlug, queuedAt: q.createdAt.toISOString(),
      }));
      const dayAgo = Date.now() - 24 * 3600 * 1000;
      const due = pending.find((q) => !q.lastRemindedAt || q.lastRemindedAt.getTime() < dayAgo);
      if (due) {
        const more = pending.length > 1 ? ` (+${pending.length - 1} more queued)` : "";
        const remindLine = `Also — you queued “${due.title}”${due.kind !== "custom" ? " from your brief" : ""}${more}. Want me to handle it now?`;
        displayText = displayText ? `${displayText}\n\n${remindLine}` : remindLine;
        await db.update(schema.queuedActions).set({ lastRemindedAt: new Date() })
          .where(eq(schema.queuedActions.id, due.id));
      }
    } catch (e) {
      console.warn("[inventory] queued-actions reminder failed (non-fatal):", e);
    }
  }

  let projectThesis: { purpose: string | null; goals: string[] } | null = null;
  if (scopedProject?.summaryJson) {
    try {
      const s = JSON.parse(scopedProject.summaryJson) as { purpose?: string; outcomeGoals?: Array<{ statement?: string }> };
      const purpose = typeof s.purpose === "string" && s.purpose.trim() ? s.purpose.trim() : null;
      const goals = Array.isArray(s.outcomeGoals)
        ? s.outcomeGoals.map((g) => g?.statement).filter((g): g is string => typeof g === "string" && !!g.trim())
        : [];
      if (purpose || goals.length) projectThesis = { purpose, goals };
    } catch { }
  }

  const regroundDecision = scopedProject && autoground
    ? needsReground({ summaryJson: scopedProject.summaryJson ?? null, localHead, throttleHours: REGROUND_THROTTLE_HOURS, upgradeDocInferred: UPGRADE_DOC_INFERRED })
    : { reground: false, reason: !scopedProject ? "no-scope" : "opted-out" };

  return NextResponse.json(
    {
      filterMode,
      latestCliVersion: getLatestCliVersion(),
      scopedTo: scopedProject ? `${scopedProject.slug} (${scopedProject.githubFullName})` : null,
      needsReground: regroundDecision.reground,
      regroundReason: regroundDecision.reason,
      autoground,
      projectThesis,
      keystoneUpgrades,
      productRepos: productRepoCount,
      days,
      windowReason,
      minCosine: applyFloor ? projectFloor : null,
      totalConsidered,
      afterEligibility,
      afterFilter,
      returned: candidatesOut.length,
      displayText: withUpgradeNudge(displayText, upgradeNudge),
      candidates: candidatesOut,
      leap: leapOut,
      queuedActions: queuedOut,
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
