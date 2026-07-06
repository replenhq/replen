import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";
import { repoCiMatch } from "../lib/resolve-repo";
import { recordEvent } from "../scheduler/events";
import { parseManifests } from "./manifest-parser";
import { fetchFile, GitHubApiError } from "../github/repo-content";
import {
  probeDepHealth,
  mapWithConcurrency,
  PROBE_CONCURRENCY,
  needsHealthRefresh,
  type DepHealthCache,
  type UpstreamHealth,
  cacheKey,
} from "./dep-health";
import { suggestPrune, tierForVerdict, approachForVerdict, type PruneVerdict } from "./prune-suggester";
import { resolveProvider } from "../lib/llm-routing";
import type { ProjectActivitySummary } from "./activity-summary";
import type { ProjectSummary } from "./summarize";
import { LlmQuotaError } from "../analyzer/llm";

const MAX_LLM_CALLS_PER_RUN = parseInt(process.env.PRUNE_MAX_LLM_PER_RUN ?? "20", 10);

export async function runPruneSuggestions(runId: number, userId: number, ghToken: string | undefined): Promise<{ matchesCreated: number }> {
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));
  if (projects.length === 0) return { matchesCreated: 0 };
  if (!ghToken) {
    void recordEvent(runId, userId, "scan", "Prune skipped: no GitHub PAT on /settings");
    return { matchesCreated: 0 };
  }

  let llmCallsThisRun = 0;
  let totalMatches = 0;

  for (const p of projects) {
    if (llmCallsThisRun >= MAX_LLM_CALLS_PER_RUN) {
      void recordEvent(runId, userId, "scan", `Prune: hit per-run LLM cap (${MAX_LLM_CALLS_PER_RUN}); pausing for ${p.slug} and remainder`);
      break;
    }

    if (!p.githubFullName || !/^[\w.-]+\/[\w.-]+$/.test(p.githubFullName)) continue;
    const [pOwner, pName] = p.githubFullName.split("/");

    let manifest;
    try {
      manifest = await parseManifests(async (filename) => {
        try { return await fetchFile(pOwner, pName, filename, ghToken); }
        catch (e) {
          if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
          return null;
        }
      });
    } catch (e) {
      if (e instanceof GitHubApiError) {
        void recordEvent(runId, userId, "scan", `Prune: GitHub API ${e.status} fetching manifests for ${p.slug} — pausing`);
        break;
      }
      console.warn(`[prune] ${p.slug} manifest fetch failed:`, e);
      continue;
    }
    if (!manifest.hasManifest || manifest.deps.length === 0) {
      continue;
    }

    const refreshDecision = needsHealthRefresh({
      depHealthJson: p.depHealthJson ?? null,
      depHealthGeneratedAt: p.depHealthGeneratedAt ?? null,
    });

    let healthCache: DepHealthCache;
    if (refreshDecision.regen) {
      void recordEvent(runId, userId, "scan", `Refreshing dep health for ${p.slug} (${refreshDecision.reason}, ${manifest.deps.length} deps)`);
      const entries: Record<string, UpstreamHealth> = {};
      const healths = await mapWithConcurrency(manifest.deps, PROBE_CONCURRENCY, (d) => probeDepHealth(d));
      for (let i = 0; i < manifest.deps.length; i++) {
        const d = manifest.deps[i];
        entries[cacheKey(d.ecosystem, d.name)] = healths[i];
      }
      healthCache = { generatedAt: new Date().toISOString(), entries };
      await db
        .update(schema.projectProfiles)
        .set({
          depHealthJson: JSON.stringify(healthCache),
          depHealthGeneratedAt: new Date(),
        })
        .where(eq(schema.projectProfiles.id, p.id));
    } else {
      try {
        healthCache = JSON.parse(p.depHealthJson!) as DepHealthCache;
      } catch {
        console.warn(`[prune] ${p.slug}: corrupt dep_health_json, skipping`);
        continue;
      }
    }

    const flagged: { dep: typeof manifest.deps[0]; health: UpstreamHealth }[] = [];
    for (const d of manifest.deps) {
      const h = healthCache.entries[cacheKey(d.ecosystem, d.name)];
      if (!h) continue;
      if (h.verdict === "stale" || h.verdict === "dead" || h.verdict === "archived") {
        flagged.push({ dep: d, health: h });
      }
    }
    if (flagged.length === 0) {
      continue;
    }

    const existingPruneMatches = await db
      .select({ depName: schema.matches.prunedDepName })
      .from(schema.matches)
      .where(and(
        eq(schema.matches.userId, userId),
        eq(schema.matches.projectId, p.id),
        eq(schema.matches.discoveryMode, "prune"),
      ));
    const existingDeps = new Set(existingPruneMatches.map((r) => r.depName).filter((x): x is string => !!x));

    let projectSummaryText: string | null = null;
    if (p.summaryJson) {
      try {
        const s = JSON.parse(p.summaryJson) as ProjectSummary;
        projectSummaryText = s.purpose ?? null;
      } catch { }
    }
    let activitySummary: ProjectActivitySummary | null = null;
    if (p.activityJson) {
      try {
        activitySummary = JSON.parse(p.activityJson) as ProjectActivitySummary;
      } catch { }
    }

    void recordEvent(runId, userId, "score", `Prune: ${flagged.length} stale dep(s) in ${p.slug}, scoring`);

    for (const { dep, health } of flagged) {
      if (llmCallsThisRun >= MAX_LLM_CALLS_PER_RUN) break;
      if (existingDeps.has(dep.name)) {
        continue;
      }

      llmCallsThisRun++;
      let verdict: PruneVerdict | null;
      try {
        verdict = await suggestPrune({
          projectName: p.name,
          projectSlug: p.slug,
          projectSummary: projectSummaryText,
          activity: activitySummary,
          dep: { name: dep.name, version: dep.version, ecosystem: dep.ecosystem },
          health,
          provider: resolveProvider({ sensitivity: p.sensitivity, llmProvider: p.llmProvider }),
        });
      } catch (e) {
        if (e instanceof LlmQuotaError) throw e;
        console.warn(`[prune] ${p.slug}/${dep.name} failed:`, e);
        continue;
      }
      if (!verdict || verdict.action === "keep") {
        continue;
      }

      if (!health.githubFullName) continue;
      const [ghOwner, ghName] = health.githubFullName.split("/");
      const repoId = await ensureRepoRow(ghOwner, ghName, health);

      const writeupMd = verdict.writeup || verdict.summary || "(no writeup)";
      const tier = tierForVerdict(verdict);
      const approach = approachForVerdict(verdict);

      await db.insert(schema.matches).values({
        userId,
        repoId,
        projectId: p.id,
        runId,
        relevance: tier,
        relevanceScore: verdict.score,
        summary: verdict.summary,
        whyUseful: verdict.whyUseful,
        suggestedUse: verdict.suggestedUse,
        integrationApproach: approach,
        risks: verdict.risks,
        writeupMd,
        userStatus: "unread",
        createdAt: new Date(),
        sourceKind: "prune",
        discoveryMode: "prune",
        prunedDepName: dep.name,
        prunedDepEcosystem: dep.ecosystem,
        prunedDepAction: verdict.action,
        prunedDepVersion: dep.version,
        prunedDepReplacement: verdict.action === "replace" ? (verdict.replacementName ?? null) : null,
      });
      totalMatches++;
      void recordEvent(
        runId,
        userId,
        "match",
        `Prune: ${dep.name} (${dep.ecosystem}) → ${p.slug} (${verdict.action} · ${tier} · ${verdict.score})`,
      );
    }
  }

  if (totalMatches > 0) {
    void recordEvent(runId, userId, "score", `Prune: ${totalMatches} suggestion(s) added across ${projects.length} project(s)`);
  }
  return { matchesCreated: totalMatches };
}

async function ensureRepoRow(owner: string, name: string, health: UpstreamHealth): Promise<number> {
  const existing = await db
    .select({ id: schema.repos.id })
    .from(schema.repos)
    .where(repoCiMatch(owner, name))
    .get();
  if (existing) return existing.id;

  const now = new Date();
  const inserted = await db
    .insert(schema.repos)
    .values({
      owner,
      name,
      url: `https://github.com/${owner}/${name}`,
      description: null,
      stars: health.stars,
      pushedAt: health.lastPushIso ? new Date(health.lastPushIso) : null,
      firstSeenAt: now,
      lastSeenAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.repos.id })
    .get();
  if (inserted?.id) return inserted.id;
  const row = await db
    .select({ id: schema.repos.id })
    .from(schema.repos)
    .where(repoCiMatch(owner, name))
    .get();
  if (!row) throw new Error(`could not ensure repo ${owner}/${name}`);
  return row.id;
}
