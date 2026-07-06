import { db, schema } from "../db/client";
import { and, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { runDiscoveredFetchers, runScoutedFetchers } from "../fetchers";
import { runAnalysis } from "../analyzer/pipeline";
import { discoverProjectsForUser, parseShapeJson, upsertProjects } from "../projects/loader";
import { sendDigestEmail } from "../email/send";
import { sendHighRelevanceWebhook } from "../email/webhook";
import { resolveUserConfig, type UserConfig } from "./user-config";
import { beginUsageTracking, endUsageTracking, hasPrimaryKey, LlmQuotaError } from "../analyzer/llm";
import {
  embed,
  projectEmbeddingText,
  serialiseEmbedding,
  serialiseFacetEmbeddings,
  parseFacetCodeHash,
} from "../lib/embeddings";
import { facetInputsFor, embedFacets } from "../projects/facets";
import { embedCodeFacets, mergeCodeFacets, blobHasCodeFacets } from "../projects/immersion";
import { isSelfHost, resolveImmersionTier } from "../lib/immersion-tier";
import { projectQualityIssues, qualityGateSummary } from "../projects/quality";
import { buildUserGraph } from "../graph/build";
import { refreshCatalogue, promoteCandidatesToCatalogue } from "../catalogue/builder";
import { SEED_CAPABILITIES, isSeedCapability } from "../catalogue/seed-capabilities";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
import { generateProjectSummary, needsRegeneration, PROMPT_VERSION, type ProjectSummary } from "../projects/summarize";
import { assessDocSparsity } from "../projects/self-improvement";
import { testUserIds } from "../lib/test-cohort";
import {
  generateSearchVectors,
  vectorsNeedRegeneration,
  VECTORS_PROMPT_VERSION,
} from "../projects/search-vectors";
import { probeActivityViaApi } from "../github/activity-via-api";
import { GitHubApiError } from "../github/repo-content";
import { summariseActivity, needsActivityRefresh } from "../projects/activity-summary";
import { runPruneSuggestions } from "../projects/run-prune-suggestions";
import { runSynthesis } from "../projects/run-synthesis";
import { totalCostUsd } from "../lib/pricing";
import { recordEvent } from "./events";
import { readUserSecret } from "../lib/user-secrets";
import { detectPruneConflicts, type PruneVerdict } from "../analyzer/eligibility";
import { inArray } from "drizzle-orm";

function friendlyRegenReason(reason: string): string {
  switch (reason) {
    case "no-summary":
    case "no-vectors":
    case "no-activity":
    case "no-summary-yet":
      return "first run";
    case "stale":
    case "stale-summary":
    case "stale-vectors":
    case "stale-activity":
      return "refreshing";
    case "head-changed":
      return "repo updated";
    case "prompt-version-bump":
      return "prompt updated";
    default:
      return reason;
  }
}

const STALE_RUN_MS = 45 * 60_000;

async function claimRunSlot(userId: number): Promise<number | null> {
  const staleCutoff = new Date(Date.now() - STALE_RUN_MS);
  await db
    .update(schema.digestRuns)
    .set({ finishedAt: new Date() })
    .where(and(
      eq(schema.digestRuns.userId, userId),
      isNull(schema.digestRuns.finishedAt),
      lt(schema.digestRuns.startedAt, staleCutoff),
    ));
  const nowSec = Math.floor(Date.now() / 1000);
  const res = await db.run(sql`
    INSERT INTO digest_runs (user_id, started_at)
    SELECT ${userId}, ${nowSec}
    WHERE NOT EXISTS (
      SELECT 1 FROM digest_runs WHERE user_id = ${userId} AND finished_at IS NULL
    )
  `);
  const affected = (res as { rowsAffected?: number }).rowsAffected ?? 0;
  if (affected === 0) return null;
  const rowid = (res as { lastInsertRowid?: bigint | number }).lastInsertRowid;
  return rowid != null ? Number(rowid) : null;
}

export async function startPipelineForUser(userId: number): Promise<{ runId: number } | { skipped: string }> {
  const cfg = await resolveUserConfig(userId);
  const settings = await db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get();

  const cap = Number(settings?.dailyCostCapUsd ?? 0);
  if (cap > 0) {
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const sumRow = await db
      .select({ s: sql<number>`coalesce(sum(${schema.digestRuns.costUsd}), 0)` })
      .from(schema.digestRuns)
      .where(and(eq(schema.digestRuns.userId, userId), gte(schema.digestRuns.startedAt, since)))
      .get();
    const spent24h = Number(sumRow?.s ?? 0);
    if (spent24h >= cap) {
      console.warn(`[pipeline] user=${userId} skipped: 24h spend $${spent24h.toFixed(2)} >= cap $${cap.toFixed(2)}`);
      await db.insert(schema.digestRuns).values({
        userId,
        startedAt: new Date(),
        finishedAt: new Date(),
        pausedReason: `cost-cap (24h $${spent24h.toFixed(2)} ≥ $${cap.toFixed(2)})`,
      });
      return { skipped: "cost-cap" };
    }
  }

  const runId = await claimRunSlot(userId);
  if (runId === null) {
    console.warn(`[pipeline] user=${userId} skipped: a run is already in flight`);
    return { skipped: "in-flight" };
  }

  void executePipeline(runId, userId, cfg, settings).catch((e) =>
    console.error(`[pipeline] user=${userId} fire-and-forget execute crashed:`, e),
  );
  return { runId };
}

export async function runPipelineForUser(userId: number) {
  const cfg = await resolveUserConfig(userId);
  const settings = await db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get();

  const cap = Number(settings?.dailyCostCapUsd ?? 0);
  if (cap > 0) {
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const sumRow = await db
      .select({ s: sql<number>`coalesce(sum(${schema.digestRuns.costUsd}), 0)` })
      .from(schema.digestRuns)
      .where(and(eq(schema.digestRuns.userId, userId), gte(schema.digestRuns.startedAt, since)))
      .get();
    const spent24h = Number(sumRow?.s ?? 0);
    if (spent24h >= cap) {
      console.warn(`[pipeline] user=${userId} skipped: 24h spend $${spent24h.toFixed(2)} >= cap $${cap.toFixed(2)}`);
      await db.insert(schema.digestRuns).values({
        userId,
        startedAt: new Date(),
        finishedAt: new Date(),
        pausedReason: `cost-cap (24h $${spent24h.toFixed(2)} ≥ $${cap.toFixed(2)})`,
      });
      return;
    }
  }

  const runId = await claimRunSlot(userId);
  if (runId === null) {
    console.warn(`[pipeline] user=${userId} skipped: a run is already in flight`);
    return;
  }

  await executePipeline(runId, userId, cfg, settings);
}

async function executePipeline(
  runId: number,
  userId: number,
  cfg: UserConfig,
  settings: typeof schema.userSettings.$inferSelect | undefined,
) {
  let errorLog: string | null = null;
  let pausedReason: string | null = null;
  let candidatesFound = 0;
  let reposAnalyzed = 0;
  let matchesCreated = 0;
  let emailSent = false;

  beginUsageTracking();
  try {
    void recordEvent(runId, userId, "scan", "Loading project profiles from GitHub…");
    await loadProjectsForUser(runId, userId, cfg).catch((e) =>
      console.warn(`[pipeline] user=${userId} project load failed:`, e),
    );
    void recordEvent(runId, userId, "fetch_start", "Pulling candidates from your sources…");
    const discovered = await runDiscoveredFetchers(userId, cfg);
    candidatesFound = discovered.inserted;
    void recordEvent(runId, userId, "fetch_done", `Discovered pool: ${discovered.inserted} new candidate(s) (${discovered.total} seen)`);

    await refreshStaleProjectSummaries(runId, userId).catch((e) =>
      console.warn(`[pipeline] user=${userId} summary refresh failed:`, e),
    );
    await refreshStaleSearchVectors(runId, userId).catch((e) =>
      console.warn(`[pipeline] user=${userId} vectors refresh failed:`, e),
    );
    await refreshStaleActivity(runId, userId, cfg).catch((e) =>
      console.warn(`[pipeline] user=${userId} activity refresh failed:`, e),
    );

    await refreshStaleProjectEmbeddings(runId, userId).catch((e) =>
      console.warn(`[pipeline] user=${userId} project embeddings failed:`, e),
    );

    if (isSelfHost()) {
      await refreshStaleProjectCodeFacets(runId, userId, settings).catch((e) =>
        console.warn(`[pipeline] user=${userId} immersion code facets failed:`, e),
      );
    }

    await (async () => {
      const projs = await db
        .select({
          slug: schema.projectProfiles.slug, summaryJson: schema.projectProfiles.summaryJson,
          tags: schema.projectProfiles.tags, facetEmbeddings: schema.projectProfiles.facetEmbeddings,
          embedding: schema.projectProfiles.embedding, depVersions: schema.projectProfiles.depVersions,
          readmeMd: schema.projectProfiles.readmeMd, claudeMd: schema.projectProfiles.claudeMd,
        })
        .from(schema.projectProfiles)
        .where(and(eq(schema.projectProfiles.userId, userId), eq(schema.projectProfiles.active, true)));
      const msg = qualityGateSummary(projs.map((p) => ({ slug: p.slug ?? "?", issues: projectQualityIssues(p) })));
      if (msg) void recordEvent(runId, userId, "scan", msg);
    })().catch((e) => console.warn(`[pipeline] user=${userId} quality gate failed:`, e));

    await buildUserGraph(userId).then(
      (r) => { if (r.built) void recordEvent(runId, userId, "scan", `Atlas graph rebuilt — ${r.nodeCount} nodes, ${r.edgeCount} edges`); },
      (e) => console.warn(`[pipeline] user=${userId} atlas graph build failed:`, e),
    );

    await refreshCatalogueStep(runId, userId).catch((e) =>
      console.warn(`[pipeline] user=${userId} catalogue refresh failed:`, e),
    );

    const scouted = await runScoutedFetchers(userId, cfg);
    candidatesFound += scouted.inserted;
    if (scouted.inserted > 0 || scouted.total > 0) {
      void recordEvent(runId, userId, "fetch_done", `Scouted pool: ${scouted.inserted} new candidate(s) (${scouted.total} seen)`);
    }

    if ((settings?.subscriptionTier ?? "skill") === "skill") {
      void recordEvent(
        runId,
        userId,
        "scan",
        "Skill tier: stages 3-5 run in-session via /replen-match. Candidate inventory ready.",
      );
      return;
    }

    const analysis = await runAnalysis(runId, userId, cfg);
    reposAnalyzed = analysis.reposAnalyzed;
    matchesCreated = analysis.matchesCreated;
    try {
      const pruneResult = await runPruneSuggestions(runId, userId, cfg.githubToken);
      matchesCreated += pruneResult.matchesCreated;
    } catch (e) {
      if (e instanceof LlmQuotaError) throw e;
      console.warn(`[pipeline] user=${userId} prune suggestions failed:`, e);
    }
    try {
      const dropped = await reconcilePruneContradictions(runId, userId);
      if (dropped > 0) {
        matchesCreated -= dropped;
        void recordEvent(runId, userId, "skip", `Cross-match consistency: hid ${dropped} contradicting prune match${dropped === 1 ? "" : "es"}`);
      }
    } catch (e) {
      console.warn(`[pipeline] user=${userId} cross-match consistency failed:`, e);
    }
    try {
      await runSynthesis(runId, userId);
    } catch (e) {
      if (e instanceof LlmQuotaError) throw e;
      console.warn(`[pipeline] user=${userId} synthesis failed:`, e);
    }
    emailSent = await sendDigestEmail(runId, userId, cfg);
    if (settings?.webhookUrl) {
      try {
        const url = await readUserSecret(userId, "webhookUrl", settings.webhookUrl, "webhook-send");
        if (url) {
          await sendHighRelevanceWebhook(runId, userId, url, settings.webhookKind ?? "generic")
            .catch((e) => console.warn(`[webhook] user=${userId} failed:`, e));
        }
      } catch (e) {
        console.warn(`[webhook] user=${userId} decrypt failed:`, (e as Error).message);
      }
    }
  } catch (e) {
    errorLog = e instanceof Error ? e.stack ?? e.message : String(e);
    if (e instanceof LlmQuotaError) {
      pausedReason = `llm-quota:${e.slot}`;
      void recordEvent(
        runId,
        userId,
        "error",
        `${e.slot === "primary" ? "Primary" : "Sensitive"} LLM out of credits. Top up your API balance or switch providers on /settings.`,
      );
      console.warn(`[pipeline] user=${userId} stopped: ${e.message}`);
    } else {
      console.error(`[pipeline] user=${userId} failed`, e);
    }
  } finally {
    const usage = endUsageTracking();
    const cost = totalCostUsd(usage.calls);

    await db
      .update(schema.digestRuns)
      .set({
        finishedAt: new Date(),
        candidatesFound,
        reposAnalyzed,
        matchesCreated,
        emailSent,
        errorLog,
        deepseekInputTokens: usage.deepseekInputTokens,
        deepseekOutputTokens: usage.deepseekOutputTokens,
        anthropicInputTokens: usage.anthropicInputTokens,
        anthropicOutputTokens: usage.anthropicOutputTokens,
        costUsd: cost,
        pausedReason,
      })
      .where(eq(schema.digestRuns.id, runId));

    console.log(
      `[pipeline] done: user=${userId} run=${runId} candidates=${candidatesFound} repos=${reposAnalyzed} matches=${matchesCreated} email=${emailSent} cost=$${cost.toFixed(4)}`
    );
  }
}

export async function runPipeline() {
  const activeUsers = await db
    .select({ id: schema.users.id, email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.status, "active"));

  if (activeUsers.length === 0) {
    console.log("[pipeline] no users yet - skipping (sign in once to bootstrap)");
    return;
  }

  const CONCURRENCY = parseInt(process.env.PIPELINE_USER_CONCURRENCY ?? "3", 10);
  const queue = [...activeUsers];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) {
      const u = queue.shift();
      if (!u) return;
      try {
        await runPipelineForUser(u.id);
      } catch (e) {
        console.error(`[pipeline] user=${u.id} (${u.email}) failed`, e);
      }
    }
  });
  await Promise.all(workers);

  await promoteCandidatesToCatalogue().catch((e) =>
    console.warn(`[pipeline] candidate→catalogue promotion failed:`, e),
  );
}

async function loadProjectsForUser(runId: number, userId: number, cfg: UserConfig): Promise<void> {
  if (!cfg.githubToken) {
    void recordEvent(runId, userId, "scan", "Project load skipped: no GitHub PAT on /settings");
    return;
  }
  const settings = await db
    .select({ extraDocPaths: schema.userSettings.extraDocPaths })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .get();
  const extraDocPaths = (settings?.extraDocPaths ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const { projects, skippedNoRepo } = await discoverProjectsForUser(userId, cfg.githubToken, { extraDocPaths });
  await upsertProjects(projects, userId);
  if (skippedNoRepo.length > 0) {
    void recordEvent(
      runId,
      userId,
      "scan",
      `Project load: ${skippedNoRepo.length} project(s) need a GitHub repo set on /projects: ${skippedNoRepo.slice(0, 5).join(", ")}${skippedNoRepo.length > 5 ? `, +${skippedNoRepo.length - 5} more` : ""}`,
    );
  }
}

async function refreshStaleProjectSummaries(runId: number, userId: number): Promise<void> {
  if (!hasPrimaryKey()) {
    void recordEvent(
      runId,
      userId,
      "scan",
      "Stage 1 (project summaries) skipped: no LLM_PRIMARY_API_KEY configured. Active scouting will be disabled; discovered-pool matches only. Set LLM_PRIMARY_API_KEY to enable.",
    );
    return;
  }
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));
  if (projects.length === 0) return;

  const SUMMARY_CONCURRENCY = 3;
  let cursor = 0;
  const refreshOne = async () => {
    while (cursor < projects.length) {
      const idx = cursor++;
      const p = projects[idx];
      const decision = needsRegeneration({
        summaryJson: p.summaryJson ?? null,
        summaryHash: p.summaryHash ?? null,
        summaryGeneratedAt: p.summaryGeneratedAt ?? null,
        summaryPromptVersion: p.summaryPromptVersion ?? null,
        currentProfileHash: p.profileHash,
      });
      const sparsity = assessDocSparsity(p);
      if (sparsity.sparse) {
        void recordEvent(
          runId,
          userId,
          "skip",
          `Sparse docs in ${p.slug} — ${sparsity.reasons.join("; ")}. Open a docs PR on /projects/${p.slug}.`,
        );
      }
      if (!decision.regen) continue;
      void recordEvent(runId, userId, "scan", `Refreshing project context for ${p.slug} (${friendlyRegenReason(decision.reason)})`);
      try {
        const summary = await generateProjectSummary({
          name: p.name,
          slug: p.slug,
          readmeMd: p.readmeMd,
          claudeMd: p.claudeMd,
          techSummary: p.techSummary,
          agentReport: p.agentReport,
          shape: parseShapeJson(p.shapeJson),
        });
        if (!summary) continue;
        await db
          .update(schema.projectProfiles)
          .set({
            summaryJson: JSON.stringify(summary),
            summaryHash: p.profileHash,
            summaryGeneratedAt: new Date(),
            summaryPromptVersion: PROMPT_VERSION,
          })
          .where(eq(schema.projectProfiles.id, p.id));
      } catch (e) {
        console.warn(`[pipeline] user=${userId} summary refresh for ${p.slug} failed:`, e);
      }
    }
  };
  await Promise.allSettled(
    Array.from({ length: Math.min(SUMMARY_CONCURRENCY, projects.length) }, () => refreshOne()),
  );
}

async function refreshStaleSearchVectors(runId: number, userId: number): Promise<void> {
  if (!hasPrimaryKey()) {
    return;
  }
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));
  if (projects.length === 0) return;

  let regenerated = 0;
  const VECTOR_CONCURRENCY = 3;
  let cursor = 0;
  const refreshOne = async () => {
    while (cursor < projects.length) {
      const idx = cursor++;
      const p = projects[idx];
      const decision = vectorsNeedRegeneration({
        searchVectorsJson: p.searchVectorsJson ?? null,
        searchVectorsSummaryHash: p.searchVectorsSummaryHash ?? null,
        searchVectorsGeneratedAt: p.searchVectorsGeneratedAt ?? null,
        searchVectorsPromptVersion: p.searchVectorsPromptVersion ?? null,
        currentSummaryHash: p.summaryHash ?? null,
      });
      if (!decision.regen) continue;
      if (!p.summaryJson || !p.summaryHash) continue;
      let summary: ProjectSummary;
      try {
        summary = JSON.parse(p.summaryJson) as ProjectSummary;
      } catch {
        continue;
      }
      void recordEvent(runId, userId, "scan", `Generating search vectors for ${p.slug} (${friendlyRegenReason(decision.reason)})`);
      try {
        const vectors = await generateSearchVectors(summary, p.summaryHash);
        if (!vectors) continue;
        await db
          .update(schema.projectProfiles)
          .set({
            searchVectorsJson: JSON.stringify(vectors),
            searchVectorsSummaryHash: p.summaryHash,
            searchVectorsGeneratedAt: new Date(),
            searchVectorsPromptVersion: VECTORS_PROMPT_VERSION,
          })
          .where(eq(schema.projectProfiles.id, p.id));
        regenerated++;
      } catch (e) {
        console.warn(`[pipeline] user=${userId} vectors for ${p.slug} failed:`, e);
      }
    }
  };
  await Promise.allSettled(
    Array.from({ length: Math.min(VECTOR_CONCURRENCY, projects.length) }, () => refreshOne()),
  );
  if (regenerated > 0) {
    void recordEvent(runId, userId, "scan", `Search vectors refreshed for ${regenerated} project(s)`);
  }
}

async function refreshStaleProjectEmbeddings(runId: number, userId: number): Promise<void> {
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));
  if (projects.length === 0) return;

  let regenerated = 0;
  let skippedNoSummary = 0;
  for (const p of projects) {
    let summary: ProjectSummary | null = null;
    if (p.summaryJson) {
      try { summary = JSON.parse(p.summaryJson) as ProjectSummary; } catch { }
    }
    let tags: string[] = [];
    if (p.tags) {
      try {
        const arr = JSON.parse(p.tags);
        if (Array.isArray(arr)) tags = arr.filter((t): t is string => typeof t === "string");
      } catch { }
    }
    if (!summary && tags.length === 0 && !p.name) {
      skippedNoSummary++;
      continue;
    }

    const text = projectEmbeddingText({
      name: p.name ?? null,
      oneLiner: summary?.purpose ?? null,
      niche: summary?.keyCapabilities?.join(", ") ?? null,
      outcomeGoals: summary?.outcomeGoals?.map((g) => g.statement) ?? null,
      tags,
      primaryLanguage: p.primaryLanguage ?? null,
    });
    if (!text) continue;

    const contentHash = sha256Hex(text);

    const { hash: facetHash, inputs: facetInputs } = facetInputsFor({
      capabilities: summary?.capabilities,
      capabilityTags: summary?.capabilityTags,
      keyCapabilities: summary?.keyCapabilities,
      readmeMd: p.readmeMd,
      claudeMd: p.claudeMd,
      projectName: p.name ?? p.slug,
      projectSlug: p.slug,
      purpose: summary?.purpose,
      domainTags: tags,
    });
    let storedFacetHash: string | null = null;
    if (p.facetEmbeddings) {
      try { storedFacetHash = (JSON.parse(p.facetEmbeddings) as { hash?: string }).hash ?? null; } catch { }
    }

    const centroidStale = !(p.embeddingContentHash === contentHash && p.embedding);
    const facetsStale = storedFacetHash !== facetHash;
    if (!centroidStale && !facetsStale && (p.domainAnchor || tags.length === 0)) continue;

    const set: Partial<typeof schema.projectProfiles.$inferInsert> = { updatedAt: new Date() };

    if (centroidStale) {
      const result = await embed(text);
      if (!result) continue;
      set.embedding = serialiseEmbedding(result.vector);
      set.embeddingContentHash = contentHash;
      set.embeddingGeneratedAt = result.generatedAt;
    }

    if ((centroidStale || !p.domainAnchor) && tags.length > 0) {
      const a = await embed(tags.join(" "));
      if (a) set.domainAnchor = serialiseEmbedding(a.vector);
    }

    if (facetsStale) {
      if (facetInputs.length === 0) {
        set.facetEmbeddings = serialiseFacetEmbeddings({ hash: facetHash, facets: [] });
      } else {
        const facets = await embedFacets(facetInputs);
        if (facets.length > 0) {
          set.facetEmbeddings = serialiseFacetEmbeddings({ hash: facetHash, facets });
        }
      }
    }

    if (set.embedding === undefined && set.facetEmbeddings === undefined && set.domainAnchor === undefined) continue;

    await db
      .update(schema.projectProfiles)
      .set(set)
      .where(eq(schema.projectProfiles.id, p.id));
    regenerated++;
  }
  if (regenerated > 0) {
    void recordEvent(runId, userId, "scan", `Project embeddings refreshed for ${regenerated} project(s)`);
  }
  if (skippedNoSummary > 0) {
    void recordEvent(runId, userId, "scan", `Project embeddings skipped for ${skippedNoSummary} project(s) (no summary or tags yet)`);
  }
}

async function refreshStaleProjectCodeFacets(
  runId: number,
  userId: number,
  settings: typeof schema.userSettings.$inferSelect | undefined,
): Promise<void> {
  const accountTier = settings?.immersionTier ?? null;
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));
  if (projects.length === 0) return;

  let grounded = 0;
  let filesTotal = 0;
  let chunksTotal = 0;
  for (const p of projects) {
    const tier = resolveImmersionTier({ accountTier, repoTier: p.immersionTier });
    if (tier === "off") continue;

    const localPath = p.localPath;
    if (!localPath || localPath.startsWith("github:")) continue;
    try {
      const st = statSync(localPath);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }

    let summary: ProjectSummary | null = null;
    if (p.summaryJson) {
      try { summary = JSON.parse(p.summaryJson) as ProjectSummary; } catch { }
    }
    const specs = (summary?.capabilities ?? []).filter((c) => c?.paths?.length);
    if (specs.length === 0) continue;

    const priorHash = parseFacetCodeHash(p.facetEmbeddings);
    const result = await embedCodeFacets(specs, localPath, { priorHash });
    if (result.unchanged) continue;

    if (result.facets.length === 0 && !blobHasCodeFacets(p.facetEmbeddings)) continue;

    await db
      .update(schema.projectProfiles)
      .set({
        facetEmbeddings: mergeCodeFacets(p.facetEmbeddings, result.facets, result.hash),
        updatedAt: new Date(),
      })
      .where(eq(schema.projectProfiles.id, p.id));
    grounded++;
    filesTotal += result.filesRead;
    chunksTotal += result.chunksEmbedded;
  }
  if (grounded > 0) {
    void recordEvent(runId, userId, "scan", `Immersion: code-grounded ${grounded} project(s) — ${chunksTotal} chunk(s) from ${filesTotal} file(s)`);
  }
}

async function refreshCatalogueStep(runId: number, userId: number): Promise<void> {
  const K = Math.max(2, parseInt(process.env.REPLEN_CATALOGUE_MIN_USERS ?? "2", 10) || 2);

  const all = await db
    .select({ uid: schema.projectProfiles.userId, summaryJson: schema.projectProfiles.summaryJson })
    .from(schema.projectProfiles)
    .where(and(eq(schema.projectProfiles.active, true), eq(schema.projectProfiles.included, true)));
  const testUids = await testUserIds();
  const usersByLabel = new Map<string, Set<number>>();
  const myLabels: string[] = [];
  const mySeen = new Set<string>();
  for (const p of all) {
    if (!p.summaryJson || p.uid == null) continue;
    const uid = p.uid;
    const isTestUser = testUids.has(uid);
    let caps: string[] = [];
    try { caps = (JSON.parse(p.summaryJson) as ProjectSummary).capabilityTags ?? []; } catch { continue; }
    for (const c of caps) {
      if (typeof c !== "string") continue;
      const k = c.toLowerCase();
      if (!isTestUser) {
        let s = usersByLabel.get(k);
        if (!s) { s = new Set(); usersByLabel.set(k, s); }
        s.add(uid);
      }
      if (uid === userId && !mySeen.has(k)) { mySeen.add(k); myLabels.push(c); }
    }
  }

  const shareableMine = myLabels.filter(
    (l) => isSeedCapability(l) || (usersByLabel.get(l.toLowerCase())?.size ?? 0) >= K,
  );
  const toRefresh = Array.from(new Set([...SEED_CAPABILITIES, ...shareableMine]));
  const withheld = myLabels.length - shareableMine.length;

  const { searched, upserted } = await refreshCatalogue(toRefresh);
  if (searched > 0) {
    const note = withheld > 0 ? ` (${withheld} project-specific capabilit${withheld === 1 ? "y" : "ies"} kept private)` : "";
    void recordEvent(runId, userId, "scan", `Capability catalogue: refreshed ${searched} capabilit${searched === 1 ? "y" : "ies"} → ${upserted} librar${upserted === 1 ? "y" : "ies"} indexed${note}`);
  }
}

async function refreshStaleActivity(runId: number, userId: number, cfg: UserConfig): Promise<void> {
  if (!cfg.githubToken) {
    void recordEvent(runId, userId, "scan", "Activity refresh skipped: no GitHub PAT on /settings");
    return;
  }
  if (!hasPrimaryKey()) {
    return;
  }
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));
  if (projects.length === 0) return;
  const token = cfg.githubToken;

  let regenerated = 0;
  const rateLimitBox: { value: { retryAfterMs: number | undefined } | null } = { value: null };
  const ACTIVITY_CONCURRENCY = 3;
  let cursor = 0;
  const refreshOne = async () => {
    while (cursor < projects.length) {
      const idx = cursor++;
      const p = projects[idx];
      if (rateLimitBox.value) return;

      if (!p.githubFullName || !/^[\w.-]+\/[\w.-]+$/.test(p.githubFullName)) {
        continue;
      }
      const [owner, repoName] = p.githubFullName.split("/");

      let activity;
      try {
        activity = await probeActivityViaApi(owner, repoName, token);
      } catch (e) {
        if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) {
          rateLimitBox.value = { retryAfterMs: e.retryAfterMs };
          return;
        }
        console.warn(`[pipeline] user=${userId} activity probe for ${p.slug} (${p.githubFullName}) failed:`, e);
        continue;
      }
      if (!activity.isGitRepo) continue;

      const decision = needsActivityRefresh({
        activityJson: p.activityJson ?? null,
        activityGeneratedAt: p.activityGeneratedAt ?? null,
        activityHeadSha: p.activityHeadSha ?? null,
        currentHeadSha: activity.headSha,
      });
      if (!decision.regen) continue;

      void recordEvent(runId, userId, "scan", `Refreshing activity for ${p.slug} (${friendlyRegenReason(decision.reason)})`);

      try {
        const summary = await summariseActivity(activity, p.name, p.slug, {
          sensitivity: (p.sensitivity as "low" | "high") ?? "low",
        });
        if (!summary) continue;
        await db
          .update(schema.projectProfiles)
          .set({
            activityJson: JSON.stringify(summary),
            activityGeneratedAt: new Date(),
            activityHeadSha: activity.headSha,
          })
          .where(eq(schema.projectProfiles.id, p.id));
        regenerated++;
      } catch (e) {
        if (e instanceof LlmQuotaError) throw e;
        console.warn(`[pipeline] user=${userId} activity summarise for ${p.slug} failed:`, e);
      }
    }
  };
  await Promise.allSettled(
    Array.from({ length: Math.min(ACTIVITY_CONCURRENCY, projects.length) }, () => refreshOne()),
  );
  if (rateLimitBox.value) {
    const waitSec = rateLimitBox.value.retryAfterMs ? Math.ceil(rateLimitBox.value.retryAfterMs / 1000) : null;
    void recordEvent(
      runId,
      userId,
      "scan",
      `Activity refresh paused: GitHub API rate-limited${waitSec ? ` (retry in ${waitSec}s)` : ""}`,
    );
  }
  if (regenerated > 0) {
    void recordEvent(runId, userId, "scan", `Activity refreshed for ${regenerated} project(s)`);
  }
}

async function reconcilePruneContradictions(runId: number, userId: number): Promise<number> {
  const prunes = await db
    .select({
      id: schema.matches.id,
      action: schema.matches.prunedDepAction,
      depName: schema.matches.prunedDepName,
      replacement: schema.matches.prunedDepReplacement,
      score: schema.matches.relevanceScore,
    })
    .from(schema.matches)
    .where(and(
      eq(schema.matches.userId, userId),
      eq(schema.matches.runId, runId),
      eq(schema.matches.discoveryMode, "prune"),
    ));

  const verdicts: PruneVerdict[] = prunes
    .filter((p) => p.action === "drop" || p.action === "replace")
    .map((p) => ({
      matchId: p.id,
      action: p.action as "drop" | "replace",
      prunedDepName: p.depName ?? "",
      replacementName: p.replacement ?? null,
      relevanceScore: p.score ?? 0,
    }));

  const conflicts = detectPruneConflicts(verdicts);
  if (conflicts.length === 0) return 0;

  const loserIds = conflicts.map((c) => c.loserMatchId);
  await db
    .update(schema.matches)
    .set({ userStatus: "hidden" })
    .where(and(
      eq(schema.matches.userId, userId),
      inArray(schema.matches.id, loserIds),
    ));
  for (const c of conflicts) {
    console.log(`[reconcile] match #${c.loserMatchId} hidden: ${c.reason}`);
  }
  return conflicts.length;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPipeline().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export type { UserConfig };
