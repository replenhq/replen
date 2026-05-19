import { db, schema } from "../db/client";
import { and, eq, gt, gte, inArray, ne, isNull } from "drizzle-orm";
import { recordEvent } from "../scheduler/events";
import { findClusters, type Cluster } from "./synthesis-cluster";
import { synthesiseInsight, type SynthesisMatch, type SynthesisProjectContext } from "./synthesise-insight";
import { LlmQuotaError } from "../analyzer/llm";
import { resolveClusterProvider } from "../lib/llm-routing";
import type { ProjectSummary } from "./summarize";
import type { ProjectActivitySummary } from "./activity-summary";

const SYNTHESIS_LOOKBACK_DAYS = 7;

export async function runSynthesis(runId: number, userId: number): Promise<{ insightsCreated: number }> {
  const since = new Date(Date.now() - SYNTHESIS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const matchRows = await db
    .select({
      id: schema.matches.id,
      repoOwner: schema.repos.owner,
      repoName: schema.repos.name,
      repoUrl: schema.repos.url,
      projectId: schema.matches.projectId,
      relevance: schema.matches.relevance,
      relevanceScore: schema.matches.relevanceScore,
      summary: schema.matches.summary,
      whyUseful: schema.matches.whyUseful,
      suggestedUse: schema.matches.suggestedUse,
      integrationApproach: schema.matches.integrationApproach,
      matchedOutcome: schema.matches.matchedOutcome,
      discoveryMode: schema.matches.discoveryMode,
      prunedDepEcosystem: schema.matches.prunedDepEcosystem,
    })
    .from(schema.matches)
    .innerJoin(schema.repos, eq(schema.matches.repoId, schema.repos.id))
    .where(and(
      eq(schema.matches.userId, userId),
      gte(schema.matches.createdAt, since),
      ne(schema.matches.userStatus, "hidden"),
      isNull(schema.matches.archivedAt),
    ));

  if (matchRows.length < 3) {
    return { insightsCreated: 0 };
  }

  const projects = await db
    .select({
      id: schema.projectProfiles.id,
      slug: schema.projectProfiles.slug,
      name: schema.projectProfiles.name,
      sensitivity: schema.projectProfiles.sensitivity,
      llmProvider: schema.projectProfiles.llmProvider,
      summaryJson: schema.projectProfiles.summaryJson,
      activityJson: schema.projectProfiles.activityJson,
    })
    .from(schema.projectProfiles)
    .where(eq(schema.projectProfiles.userId, userId));

  const projectSlugById = new Map<number, string>();
  const projectBySlug = new Map<number | string, typeof projects[0]>();
  for (const p of projects) {
    projectSlugById.set(p.id, p.slug);
    projectBySlug.set(p.slug, p);
  }

  const clusters = findClusters(
    matchRows.map((m) => ({
      id: m.id,
      summary: m.summary,
      whyUseful: m.whyUseful,
      suggestedUse: m.suggestedUse,
      integrationApproach: m.integrationApproach,
      projectId: m.projectId,
      prunedDepEcosystem: m.prunedDepEcosystem,
      matchedOutcome: m.matchedOutcome,
    })),
    projectSlugById,
  );

  if (clusters.length === 0) {
    void recordEvent(runId, userId, "scan", "Synthesis: no clusters above thresholds, skipping");
    return { insightsCreated: 0 };
  }

  void recordEvent(runId, userId, "score", `Synthesis: ${clusters.length} cluster(s) identified, drafting`);

  const recentSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const recent = await db
    .select({
      evidenceMatchIds: schema.matchInsights.evidenceMatchIds,
      kind: schema.matchInsights.kind,
    })
    .from(schema.matchInsights)
    .where(and(
      eq(schema.matchInsights.userId, userId),
      gt(schema.matchInsights.createdAt, recentSince),
      ne(schema.matchInsights.userStatus, "hidden"),
    ));
  const recentSigs = new Set<string>();
  for (const r of recent) {
    try {
      const ids = JSON.parse(r.evidenceMatchIds) as number[];
      recentSigs.add(sigFor(r.kind, ids));
    } catch { }
  }

  const matchById = new Map(matchRows.map((m) => [m.id, m]));

  let insightsCreated = 0;
  for (const cluster of clusters) {
    const sig = sigFor(cluster.kind, cluster.matchIds);
    if (recentSigs.has(sig)) {
      void recordEvent(runId, userId, "scan", `Synthesis: skipping duplicate ${cluster.kind} insight (same evidence as recent insight)`);
      continue;
    }

    const synthMatches: SynthesisMatch[] = [];
    for (const id of cluster.matchIds) {
      const m = matchById.get(id);
      if (!m) continue;
      synthMatches.push({
        id: m.id,
        repoFullName: `${m.repoOwner}/${m.repoName}`,
        repoUrl: m.repoUrl ?? null,
        projectSlug: m.projectId ? projectSlugById.get(m.projectId) ?? null : null,
        relevance: m.relevance,
        relevanceScore: m.relevanceScore ?? 0,
        summary: m.summary,
        whyUseful: m.whyUseful,
        suggestedUse: m.suggestedUse,
        integrationApproach: m.integrationApproach,
        matchedOutcome: m.matchedOutcome,
        discoveryMode: m.discoveryMode,
      });
    }
    synthMatches.sort((a, b) => (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0));

    const slugsInCluster = new Set(synthMatches.map((m) => m.projectSlug).filter((s): s is string => !!s));
    const projectContexts: SynthesisProjectContext[] = [];
    const routingInputs: { sensitivity?: string | null; llmProvider?: string | null }[] = [];
    for (const slug of slugsInCluster) {
      const p = projectBySlug.get(slug);
      if (!p) continue;
      routingInputs.push({ sensitivity: p.sensitivity, llmProvider: p.llmProvider });
      const ctx = buildProjectContext(p);
      if (ctx) projectContexts.push(ctx);
    }
    const clusterProvider = resolveClusterProvider(routingInputs);

    let result;
    try {
      result = await synthesiseInsight({
        cluster,
        matches: synthMatches,
        projects: projectContexts,
        provider: clusterProvider,
      });
    } catch (e) {
      if (e instanceof LlmQuotaError) throw e;
      console.warn(`[synth] cluster kind=${cluster.kind} failed:`, e);
      continue;
    }
    if (!result) continue;

    await db.insert(schema.matchInsights).values({
      userId,
      runId,
      kind: cluster.kind,
      title: result.title,
      bodyMd: result.bodyMd,
      evidenceMatchIds: JSON.stringify(cluster.matchIds),
      primaryProjectSlug: cluster.primaryProjectSlug,
      themes: result.themes.length > 0 ? JSON.stringify(result.themes) : null,
      userStatus: "unread",
      createdAt: new Date(),
    });
    insightsCreated++;
    void recordEvent(
      runId,
      userId,
      "match",
      `Synthesis: "${result.title.slice(0, 80)}" (${cluster.kind} · ${cluster.matchIds.length} matches)`,
    );

    recentSigs.add(sig);
  }

  if (insightsCreated > 0) {
    void recordEvent(runId, userId, "score", `Synthesis: ${insightsCreated} insight(s) added`);
  }
  return { insightsCreated };
}

function buildProjectContext(p: {
  slug: string;
  name: string;
  summaryJson: string | null;
  activityJson: string | null;
}): SynthesisProjectContext | null {
  let purpose: string | null = null;
  if (p.summaryJson) {
    try {
      const s = JSON.parse(p.summaryJson) as ProjectSummary;
      purpose = s.purpose ?? null;
    } catch { }
  }
  let currentlyBuilding: string | null = null;
  if (p.activityJson) {
    try {
      const a = JSON.parse(p.activityJson) as ProjectActivitySummary;
      if (a.state === "active" && a.summary) currentlyBuilding = a.summary;
    } catch { }
  }
  return { slug: p.slug, name: p.name, purpose, currentlyBuilding };
}

function sigFor(kind: string, matchIds: number[]): string {
  return `${kind}:${[...matchIds].sort((a, b) => a - b).join(",")}`;
}

export async function deleteSynthesisForRun(runId: number, userId: number): Promise<number> {
  const existing = await db
    .select({ id: schema.matchInsights.id })
    .from(schema.matchInsights)
    .where(and(
      eq(schema.matchInsights.userId, userId),
      eq(schema.matchInsights.runId, runId),
    ));
  if (existing.length === 0) return 0;
  await db
    .delete(schema.matchInsights)
    .where(and(
      eq(schema.matchInsights.userId, userId),
      inArray(schema.matchInsights.id, existing.map((r) => r.id)),
    ));
  return existing.length;
}
