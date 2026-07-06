import { db, schema } from "../db/client";
import { and, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";
import { repoCiMatch } from "../lib/resolve-repo";
import { scanRepo, type SafetyReport } from "../scanner/safety";
import { triage } from "./triage";
import { reasonAboutRepo, renderWriteup } from "./reason";
import { scoreTargetedCandidate, type TargetedAttribution } from "./score-targeted";
import { scoreWithSourceVerification } from "./source-context";
import { scoreBookmarkAgainstProject } from "./resurface";
import { readRunOrEnv } from "./run-context";
import type { ProjectSummary } from "../projects/summarize";
import { parseShapeJson, type LocalProject } from "../projects/loader";
import type { ProjectActivitySummary } from "../projects/activity-summary";
import { shouldSkip as shouldSkipBigCo } from "../fetchers/big-co";
import { getSourceQualityWeights, parseTrendingMembership, sourceKind as sourceKindOf, sourceRank } from "../lib/source-rank";
import type { UserConfig } from "../scheduler/user-config";
import { withRunConfig } from "./run-context";
import { recordEvent } from "../scheduler/events";
import { LlmQuotaError } from "./llm";
import { decideMatchFilter } from "./match-filters";
import { checkEligibility, summariseDrops, type EligibilityVerdict } from "./eligibility";
import { getKnownDeps } from "./known-deps";
import type { RepoShape } from "../fetchers/repo-shape";

const HOURS = 36;

function parseActivitySummary(raw: string | null | undefined): ProjectActivitySummary | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ProjectActivitySummary;
  } catch {
    return null;
  }
}

export async function runAnalysis(
  runId: number,
  userId: number,
  cfg: UserConfig
): Promise<{ reposAnalyzed: number; matchesCreated: number }> {
  return withRunConfig(
    {
      llmPrimaryApiKey: cfg.llmPrimaryApiKey,
      llmPrimaryBaseUrl: cfg.llmPrimaryBaseUrl,
      llmPrimaryModel: cfg.llmPrimaryModel,
      llmSensitiveApiKey: cfg.llmSensitiveApiKey,
      llmSensitiveBaseUrl: cfg.llmSensitiveBaseUrl,
      llmSensitiveModel: cfg.llmSensitiveModel,
      llmSensitiveWireFormat: cfg.llmSensitiveWireFormat,
      deepseekApiKey: cfg.deepseekApiKey,
      anthropicApiKey: cfg.anthropicApiKey,
      githubToken: cfg.githubToken,
    },
    () => runAnalysisInner(runId, userId)
  );
}

async function runAnalysisInner(runId: number, userId: number) {
  const dbProjects = await db
    .select()
    .from(schema.projectProfiles)
    .where(eq(schema.projectProfiles.userId, userId));
  const projectsForReasoning: LocalProject[] = dbProjects.map((p) => ({
    slug: p.slug,
    path: p.path,
    name: p.name,
    readmeMd: p.readmeMd,
    claudeMd: p.claudeMd,
    techSummary: p.techSummary,
    shape: parseShapeJson(p.shapeJson),
    profileHash: p.profileHash,
    active: !!p.active,
    included: !!p.included,
    sensitivity: (p.sensitivity as "low" | "high") ?? "low",
    llmProvider: (p.llmProvider as "auto" | "deepseek" | "anthropic") ?? "auto",
    activitySummary: parseActivitySummary(p.activityJson),
  }));
  const projectIdBySlug = new Map(dbProjects.map((p) => [p.slug, p.id]));

  const since = new Date(Date.now() - HOURS * 3600 * 1000);
  const candsRaw = await db
    .select()
    .from(schema.candidates)
    .where(and(eq(schema.candidates.userId, userId), gte(schema.candidates.fetchedAt, since), isNotNull(schema.candidates.githubUrl)))
    .orderBy(desc(schema.candidates.score));

  const userSettings = await db
    .select({ detectedLanguages: schema.userSettings.detectedLanguages })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .get();
  const knownDeps = await getKnownDeps(userId, readRunOrEnv("githubToken", "GITHUB_TOKEN")).catch((e) => {
    console.warn(`[pipeline] getKnownDeps failed; degrading without dedup signal:`, e);
    return new Set<string>();
  });
  const eligibilityCtx = {
    detectedLanguages: userSettings?.detectedLanguages ?? null,
    knownDeps,
  };
  const cands: typeof candsRaw = [];
  const drops: Array<{ reason: string }> = [];
  const forceApproachByKey = new Map<string, "cleanroom-rebuild">();
  for (const c of candsRaw) {
    const m = c.githubUrl?.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    const key = m ? `${m[1].toLowerCase()}/${m[2].toLowerCase()}` : null;
    const verdict: EligibilityVerdict = checkEligibility(
      {
        primaryLanguage: c.primaryLanguage,
        repoShape: (c.repoShape as RepoShape | null) ?? null,
        postedAt: c.postedAt,
        score: c.score,
        source: c.source,
        owner: m ? m[1] : null,
        name: m ? m[2] : null,
      },
      eligibilityCtx,
    );
    if (!verdict.eligible) {
      drops.push({ reason: verdict.reason });
      continue;
    }
    if (verdict.forceApproach && key) forceApproachByKey.set(key, verdict.forceApproach);
    cands.push(c);
  }
  if (drops.length > 0) {
    const summary = summariseDrops(drops);
    void recordEvent(runId, userId, "skip", `Eligibility: dropped ${drops.length} (${summary.join(", ")})`);
  }
  console.log(`[pipeline] eligibility: ${candsRaw.length} → ${cands.length} (${drops.length} dropped)`);

  const weights = await getSourceQualityWeights(userId);

  const bestSourceByKey = new Map<string, string>();
  const scoreByKey = new Map<string, number>();
  const trendingWindowsByKey = new Map<string, string[]>();
  const targets: { owner: string; name: string; key: string }[] = [];
  type AttribWithProjectId = TargetedAttribution & { projectId: number };
  const targetedAttribByKey = new Map<string, AttribWithProjectId[]>();
  for (const c of cands) {
    const m = c.githubUrl?.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    if (!m) continue;
    const key = `${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
    const kind = sourceKindOf(c.source);
    const prev = bestSourceByKey.get(key);
    if (!prev || sourceRank(kind) < sourceRank(prev)) bestSourceByKey.set(key, kind);
    const baseScore = c.score ?? 0;
    const membership = parseTrendingMembership(c.source, c.rawJson);
    const trendingMult = membership?.multiplier ?? 1.0;
    const weighted = baseScore * (weights.get(kind) ?? 1.0) * trendingMult;
    const prevScore = scoreByKey.get(key) ?? -Infinity;
    if (weighted > prevScore) scoreByKey.set(key, weighted);
    if (membership && !trendingWindowsByKey.has(key)) {
      trendingWindowsByKey.set(key, membership.windows);
    }
    if (!targets.find((x) => x.key === key)) {
      targets.push({ owner: m[1], name: m[2].replace(/\.git$/, ""), key });
    }
    if (c.source.startsWith("gh-targeted:") && c.rawJson) {
      try {
        const raw = JSON.parse(c.rawJson) as {
          projectId?: number;
          outcome?: string;
          outcomeSource?: string;
          outcomeConfidence?: string;
          matchedTerm?: string;
        };
        if (
          typeof raw.projectId === "number" &&
          typeof raw.outcome === "string" &&
          (raw.outcomeSource === "user" || raw.outcomeSource === "inferred") &&
          (raw.outcomeConfidence === "high" || raw.outcomeConfidence === "medium")
        ) {
          const arr = targetedAttribByKey.get(key) ?? [];
          arr.push({
            projectId: raw.projectId,
            outcome: raw.outcome,
            outcomeSource: raw.outcomeSource,
            outcomeConfidence: raw.outcomeConfidence,
            matchedTerm: typeof raw.matchedTerm === "string" ? raw.matchedTerm : "",
          });
          targetedAttribByKey.set(key, arr);
        }
      } catch {
      }
    }
  }
  targets.sort((a, b) => (scoreByKey.get(b.key) ?? 0) - (scoreByKey.get(a.key) ?? 0));

  if (targets.length > 0) {
    const statusRows = await db
      .select({
        owner: schema.repos.owner,
        name: schema.repos.name,
        status: schema.matches.userStatus,
        integratedAt: schema.matches.integratedAt,
        handoffPrUrl: schema.matches.handoffPrUrl,
      })
      .from(schema.matches)
      .innerJoin(schema.repos, eq(schema.matches.repoId, schema.repos.id))
      .where(eq(schema.matches.userId, userId));
    const actionedSet = new Set<string>();
    for (const r of statusRows) {
      if (
        r.status === "starred" ||
        r.status === "bookmarked" ||
        r.status === "hidden" ||
        r.integratedAt ||
        r.handoffPrUrl
      ) {
        actionedSet.add(`${r.owner.toLowerCase()}/${r.name.toLowerCase()}`);
      }
    }
    if (actionedSet.size > 0) {
      const before = targets.length;
      for (let i = targets.length - 1; i >= 0; i--) {
        if (actionedSet.has(targets[i].key)) targets.splice(i, 1);
      }
      const skipped = before - targets.length;
      if (skipped > 0) console.log(`[pipeline] skipped ${skipped} already-actioned repos`);
    }
  }

  const DISCOVERED_CANDIDATE_CAP = Number(
    process.env.DISCOVERED_CANDIDATE_CAP ?? process.env.SERENDIPITY_CANDIDATE_CAP ?? 15
  );
  const DISCOVERED_MATCH_CAP = Number(
    process.env.DISCOVERED_MATCH_CAP ?? process.env.SERENDIPITY_MATCH_CAP ?? 3
  );
  if (targets.length > 0 && DISCOVERED_CANDIDATE_CAP >= 0) {
    const scouted: typeof targets = [];
    const discovered: typeof targets = [];
    for (const t of targets) {
      if ((targetedAttribByKey.get(t.key) ?? []).length > 0) scouted.push(t);
      else discovered.push(t);
    }
    const cappedDiscovered = discovered.slice(0, DISCOVERED_CANDIDATE_CAP);
    const dropped = discovered.length - cappedDiscovered.length;
    if (dropped > 0) {
      console.log(`[pipeline] discovered cap dropped ${dropped} candidates (kept ${cappedDiscovered.length} of ${discovered.length})`);
    }
    targets.length = 0;
    targets.push(...scouted, ...cappedDiscovered);
  }

  let reposAnalyzed = 0;
  let matchesCreated = 0;
  let abortReason: LlmQuotaError | null = null;

  const REPO_CONCURRENCY = Number(process.env.ANALYZER_REPO_CONCURRENCY) || 4;

  async function processTarget(t: typeof targets[number]) {
    const label = `${t.owner}/${t.name}`;
    void recordEvent(runId, userId, "scan", `Scanning ${label}`);

    const existing = await db
      .select()
      .from(schema.repos)
      .where(repoCiMatch(t.owner, t.name))
      .get();
    const oneDayAgo = Date.now() - 24 * 3600 * 1000;
    if (existing && existing.lastSeenAt && +existing.lastSeenAt > oneDayAgo) {
      const recentMatch = await db
        .select()
        .from(schema.matches)
        .where(and(eq(schema.matches.repoId, existing.id), eq(schema.matches.userId, userId)))
        .orderBy(desc(schema.matches.createdAt))
        .get();
      if (recentMatch && +recentMatch.createdAt > oneDayAgo) {
        void recordEvent(runId, userId, "skip", `Already analysed today: ${label}`);
        return;
      }
    }

    try {
      const safety = await scanRepo(t.owner, t.name);
      if (!safety) {
        void recordEvent(runId, userId, "skip", `Scan failed: ${label}`);
        return;
      }
      const verdict = shouldSkipBigCo(safety.meta.owner, safety.meta.stars);
      if (verdict.skip) {
        void recordEvent(runId, userId, "skip", `Skipped ${label} — ${verdict.reason}`);
        return;
      }
      reposAnalyzed++;

      const repoRow = await upsertRepo(safety, t);

      await db.insert(schema.safetyScans).values({
        repoId: repoRow.id,
        scannedAt: new Date(),
        postinstallHooks: safety.postinstallHooks.join("\n") || null,
        suspiciousPatterns: safety.suspiciousPatterns.join(", ") || null,
        ageDays: safety.ageDays,
        daysSincePush: safety.daysSincePush,
        contributorCount: safety.contributorCount,
        starVelocity: safety.starVelocity,
        secretsFound: safety.secretsFound,
        riskLevel: safety.riskLevel,
        notes: safety.notes.join("; ") || null,
      });

      const t1 = await triage(safety);
      if (!t1.shouldReason) {
        void recordEvent(runId, userId, "triage_skip", `Triaged ${label} → skip: ${t1.oneLiner}`);
        return;
      }

      const attribs = targetedAttribByKey.get(t.key) ?? [];
      if (attribs.length > 0) {
        const uniqAttribs = new Map<string, AttribWithProjectId>();
        for (const a of attribs) {
          const k = `${a.projectId}:${a.outcome}`;
          if (!uniqAttribs.has(k)) uniqAttribs.set(k, a);
        }
        void recordEvent(runId, userId, "score", `Scoring ${label} against ${uniqAttribs.size} attributed need(s)`);

        for (const attr of uniqAttribs.values()) {
          const project = projectsForReasoning.find((p) => projectIdBySlug.get(p.slug) === attr.projectId);
          if (!project) {
            console.warn(`[score-targeted] attribution references missing projectId=${attr.projectId}`);
            continue;
          }
          if (!project.included) {
            console.warn(`[score-targeted] dropping ${label} → ${project.slug}: not included`);
            continue;
          }
          const attribution: TargetedAttribution = {
            outcome: attr.outcome,
            outcomeSource: attr.outcomeSource,
            outcomeConfidence: attr.outcomeConfidence,
            matchedTerm: attr.matchedTerm,
          };
          const verifyWithSource = process.env.STAGE4_VERIFY_WITH_SOURCE === "1";
          const forceApproach = forceApproachByKey.get(t.key);
          let ta;
          try {
            ta = verifyWithSource
              ? await scoreWithSourceVerification(safety, project, attribution, {
                  token: readRunOrEnv("githubToken", "GITHUB_TOKEN") ?? null,
                  forceApproach,
                })
              : await scoreTargetedCandidate(safety, project, attribution, { forceApproach });
          } catch (e) {
            if (e instanceof LlmQuotaError) throw e;
            console.warn(`[score-targeted] ${label} → ${project.slug} failed`, e);
            continue;
          }
          if (!ta) continue;
          const score = ta.relevanceScore ?? 0;
          if (ta.relevance !== "general-awareness" && score < 50) continue;
          if (ta.relevance === "general-awareness" && score < 25) {
            void recordEvent(
              runId,
              userId,
              "score",
              `Dropped ${label} → ${project.slug}: GA at ${score} (below scouted floor 25)`,
            );
            continue;
          }
          const writeup = renderWriteup(
            { owner: safety.meta.owner, name: safety.meta.name, url: `https://github.com/${safety.meta.owner}/${safety.meta.name}` },
            { oneLiner: "", safetyNotes: "", perProject: [ta] },
            ta,
            safety
          );
          const drop = decideMatchFilter({
            writeupMd: writeup,
            summary: ta.summary,
            whyUseful: ta.whyUseful,
            suggestedUse: ta.suggestedUse,
            risks: ta.risks,
            integrationApproach: ta.integrationApproach,
            projectId: attr.projectId,
          });
          if (drop.drop) {
            void recordEvent(runId, userId, "score", `Dropped ${label} → ${project.slug}: ${drop.reason}`);
            continue;
          }
          await db.insert(schema.matches).values({
            userId,
            repoId: repoRow.id,
            projectId: attr.projectId,
            runId,
            relevance: ta.relevance,
            relevanceScore: ta.relevanceScore,
            summary: ta.summary,
            whyUseful: ta.whyUseful,
            suggestedUse: ta.suggestedUse,
            integrationApproach: ta.integrationApproach,
            effortBand: ta.effortBand ?? null,
            risks: ta.risks,
            writeupMd: writeup,
            userStatus: "unread",
            createdAt: new Date(),
            sourceKind: bestSourceByKey.get(t.key) ?? null,
            matchedOutcome: ta.matchedOutcome,
            matchedOutcomeSource: ta.matchedOutcomeSource,
            matchedOutcomeConfidence: ta.matchedOutcomeConfidence,
            discoveryMode: "scouted",
          });
          matchesCreated++;
          void recordEvent(
            runId,
            userId,
            "match",
            `Match: ${label} → ${project.slug} (${ta.relevance} · ${ta.relevanceScore ?? "—"} · need: ${ta.matchedOutcome.slice(0, 50)}…)`
          );
        }
        return;
      }

      void recordEvent(runId, userId, "reason", `Reasoning about ${label} against ${projectsForReasoning.length} projects`);
      const trendingWindows = trendingWindowsByKey.get(t.key);
      const reasoning = await reasonAboutRepo(
        safety,
        projectsForReasoning,
        trendingWindows ? { trendingWindows } : null,
      );

      const candidateSourceKind = bestSourceByKey.get(t.key) ?? null;
      const SOCIAL_KINDS = new Set(["hn", "reddit", "threads", "tiktok"]);
      const floor = candidateSourceKind && SOCIAL_KINDS.has(candidateSourceKind) ? 30 : 50;
      for (const pa of reasoning.perProject) {
        if ((pa.relevanceScore ?? 0) < floor) continue;
        const project = projectsForReasoning.find((p) => p.slug === pa.projectSlug);
        if (project && !project.included) {
          console.warn(`[analyze] dropping match: project ${project.slug} not included`);
          continue;
        }
        const writeup = renderWriteup(
          { owner: safety.meta.owner, name: safety.meta.name, url: `https://github.com/${safety.meta.owner}/${safety.meta.name}` },
          reasoning,
          pa,
          safety
        );
        const pid = project ? projectIdBySlug.get(project.slug) ?? null : null;
        const drop = decideMatchFilter({
          writeupMd: writeup,
          summary: pa.summary,
          whyUseful: pa.whyUseful,
          suggestedUse: pa.suggestedUse,
          risks: pa.risks,
          integrationApproach: pa.integrationApproach,
          projectId: pid,
        });
        if (drop.drop) {
          const projSlug = project?.slug ?? "_general";
          void recordEvent(runId, userId, "score", `Dropped ${label} → ${projSlug}: ${drop.reason}`);
          continue;
        }
        await db.insert(schema.matches).values({
          userId,
          repoId: repoRow.id,
          projectId: pid,
          runId,
          relevance: pa.relevance,
          relevanceScore: pa.relevanceScore,
          summary: pa.summary,
          whyUseful: pa.whyUseful,
          suggestedUse: pa.suggestedUse,
          integrationApproach: pa.integrationApproach,
          effortBand: pa.effortBand ?? null,
          risks: pa.risks,
          writeupMd: writeup,
          userStatus: "unread",
          createdAt: new Date(),
          sourceKind: bestSourceByKey.get(t.key) ?? null,
          discoveryMode: "discovered",
        });
        matchesCreated++;
        const projSlug = project?.slug ?? "_general";
        void recordEvent(
          runId,
          userId,
          "match",
          `Match: ${label} → ${projSlug} (${pa.relevance} · ${pa.relevanceScore ?? "—"})`
        );
      }
    } catch (e) {
      if (e instanceof LlmQuotaError) {
        abortReason = e;
        throw e;
      }
      console.error(`[analyze] ${t.owner}/${t.name} failed`, e);
      void recordEvent(runId, userId, "error", `Failed: ${t.owner}/${t.name}`);
    }
  }

  let cursor = 0;
  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(REPO_CONCURRENCY, targets.length); i++) {
    workers.push((async () => {
      while (cursor < targets.length) {
        if (abortReason) return;
        const idx = cursor++;
        try {
          await processTarget(targets[idx]);
        } catch {
        }
      }
    })());
  }
  await Promise.allSettled(workers);
  if (abortReason) throw abortReason;

  try {
    const created = await runResurfacePass(runId, userId, dbProjects);
    matchesCreated += created;
  } catch (e) {
    if (e instanceof LlmQuotaError) throw e;
    console.warn(`[resurface] pass failed for user=${userId}, continuing`, e);
  }

  if (DISCOVERED_MATCH_CAP >= 0) {
    const discoveredRows = await db
      .select({ id: schema.matches.id, score: schema.matches.relevanceScore })
      .from(schema.matches)
      .where(and(
        eq(schema.matches.userId, userId),
        eq(schema.matches.runId, runId),
        eq(schema.matches.discoveryMode, "discovered"),
      ))
      .orderBy(desc(schema.matches.relevanceScore));
    if (discoveredRows.length > DISCOVERED_MATCH_CAP) {
      const toDelete = discoveredRows.slice(DISCOVERED_MATCH_CAP).map((r) => r.id);
      for (const id of toDelete) {
        await db.delete(schema.matches).where(eq(schema.matches.id, id));
      }
      const removed = toDelete.length;
      matchesCreated -= removed;
      console.log(`[pipeline] discovered match cap pruned ${removed} (kept top ${DISCOVERED_MATCH_CAP})`);
      void recordEvent(runId, userId, "skip", `Trimmed ${removed} discovered matches over cap of ${DISCOVERED_MATCH_CAP}`);
    }
  }

  return { reposAnalyzed, matchesCreated };
}

async function upsertRepo(safety: SafetyReport, t: { owner: string; name: string }) {
  const now = new Date();
  const existing = await db
    .select()
    .from(schema.repos)
    .where(repoCiMatch(t.owner, t.name))
    .get();
  if (existing) {
    await db
      .update(schema.repos)
      .set({
        description: safety.meta.description,
        stars: safety.meta.stars,
        forks: safety.meta.forks,
        license: safety.meta.license,
        primaryLanguage: safety.meta.language,
        pushedAt: safety.meta.pushedAt ? new Date(safety.meta.pushedAt) : null,
        createdAt: safety.meta.createdAt ? new Date(safety.meta.createdAt) : null,
        defaultBranch: safety.meta.defaultBranch,
        readmeMd: safety.readmeMd,
        readmeSha: safety.readmeSha,
        lastSeenAt: now,
      })
      .where(eq(schema.repos.id, existing.id));
    return existing;
  }
  const ins = await db
    .insert(schema.repos)
    .values({
      owner: t.owner,
      name: t.name,
      url: `https://github.com/${t.owner}/${t.name}`,
      description: safety.meta.description,
      stars: safety.meta.stars,
      forks: safety.meta.forks,
      license: safety.meta.license,
      primaryLanguage: safety.meta.language,
      pushedAt: safety.meta.pushedAt ? new Date(safety.meta.pushedAt) : null,
      createdAt: safety.meta.createdAt ? new Date(safety.meta.createdAt) : null,
      defaultBranch: safety.meta.defaultBranch,
      readmeMd: safety.readmeMd,
      readmeSha: safety.readmeSha,
      firstSeenAt: now,
      lastSeenAt: now,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (ins) return ins;
  const row = await db
    .select()
    .from(schema.repos)
    .where(repoCiMatch(t.owner, t.name))
    .get();
  return row!;
}

const RESURFACE_RETRY_DAYS = 20;

type DbProject = typeof schema.projectProfiles.$inferSelect;

async function runResurfacePass(
  runId: number,
  userId: number,
  dbProjects: DbProject[],
): Promise<number> {
  if (process.env.RESURFACE_ENABLED === "0") return 0;
  const PER_RUN_CAP = Number(process.env.RESURFACE_PER_RUN_CAP ?? 30);
  if (PER_RUN_CAP <= 0) return 0;

  const eligibleProjects = dbProjects.filter(
    (p) => p.included && p.summaryJson && p.searchVectorsJson,
  );
  if (eligibleProjects.length === 0) {
    console.log(`[resurface] user=${userId} skip: no eligible projects (need Stage 1+2 complete)`);
    return 0;
  }

  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
  const bookmarks = await db
    .select()
    .from(schema.matches)
    .where(and(
      eq(schema.matches.userId, userId),
      eq(schema.matches.userStatus, "bookmarked"),
      eq(schema.matches.relevance, "general-awareness"),
      isNull(schema.matches.archivedAt),
    ))
    .orderBy(desc(schema.matches.createdAt));
  if (bookmarks.length === 0) return 0;

  const aged = bookmarks.filter((b) => +b.createdAt < +dayAgo);
  if (aged.length === 0) {
    console.log(`[resurface] user=${userId} skip: ${bookmarks.length} bookmarks all <24h old`);
    return 0;
  }

  const existingMatches = await db
    .select({ repoId: schema.matches.repoId, projectId: schema.matches.projectId })
    .from(schema.matches)
    .where(eq(schema.matches.userId, userId));
  const matchedPairs = new Set<string>();
  for (const r of existingMatches) {
    if (r.projectId !== null) matchedPairs.add(`${r.repoId}:${r.projectId}`);
  }

  const retryCutoff = new Date(Date.now() - RESURFACE_RETRY_DAYS * 24 * 3600 * 1000);
  const recentAttempts = await db
    .select({
      repoId: schema.resurfaceAttempts.repoId,
      projectId: schema.resurfaceAttempts.projectId,
    })
    .from(schema.resurfaceAttempts)
    .where(and(
      eq(schema.resurfaceAttempts.userId, userId),
      gte(schema.resurfaceAttempts.attemptedAt, retryCutoff),
    ));
  const recentlyAttempted = new Set<string>();
  for (const a of recentAttempts) recentlyAttempted.add(`${a.repoId}:${a.projectId}`);

  type Candidate = {
    bookmark: typeof bookmarks[number];
    project: DbProject;
    summary: ProjectSummary;
  };
  const candidates: Candidate[] = [];
  for (const b of aged) {
    for (const p of eligibleProjects) {
      if (p.id === b.projectId) continue;
      const key = `${b.repoId}:${p.id}`;
      if (matchedPairs.has(key)) continue;
      if (recentlyAttempted.has(key)) continue;
      let summary: ProjectSummary;
      try {
        summary = JSON.parse(p.summaryJson ?? "{}") as ProjectSummary;
      } catch {
        continue;
      }
      if (!Array.isArray(summary.outcomeGoals) || summary.outcomeGoals.length === 0) continue;
      candidates.push({ bookmark: b, project: p, summary });
      if (candidates.length >= PER_RUN_CAP) break;
    }
    if (candidates.length >= PER_RUN_CAP) break;
  }

  if (candidates.length === 0) {
    console.log(`[resurface] user=${userId} no eligible (bookmark, project) pairs after filtering`);
    return 0;
  }

  console.log(`[resurface] user=${userId} processing ${candidates.length} pair(s) (cap=${PER_RUN_CAP})`);
  void recordEvent(runId, userId, "scan", `Resurface: evaluating ${candidates.length} bookmark(s) against your projects`);

  const scanByRepoId = new Map<number, SafetyReport>();
  const repoRowById = new Map<number, typeof schema.repos.$inferSelect>();
  let created = 0;

  for (const c of candidates) {
    const { bookmark, project, summary } = c;
    let repoRow = repoRowById.get(bookmark.repoId);
    if (!repoRow) {
      const r = await db.select().from(schema.repos).where(eq(schema.repos.id, bookmark.repoId)).get();
      if (!r) continue;
      repoRow = r;
      repoRowById.set(bookmark.repoId, r);
    }
    let safety = scanByRepoId.get(bookmark.repoId);
    if (!safety) {
      const s = await scanRepo(repoRow.owner, repoRow.name);
      if (!s) {
        console.warn(`[resurface] scan failed for ${repoRow.owner}/${repoRow.name}; skipping bookmark`);
        continue;
      }
      safety = s;
      scanByRepoId.set(bookmark.repoId, s);
    }

    const localProject: LocalProject = {
      slug: project.slug,
      path: project.path,
      name: project.name,
      readmeMd: project.readmeMd,
      claudeMd: project.claudeMd,
      techSummary: project.techSummary,
      shape: parseShapeJson(project.shapeJson),
      profileHash: project.profileHash,
      active: !!project.active,
      included: !!project.included,
      sensitivity: (project.sensitivity as "low" | "high") ?? "low",
      llmProvider: (project.llmProvider as "auto" | "deepseek" | "anthropic") ?? "auto",
      activitySummary: parseActivitySummary(project.activityJson),
    };

    let result;
    try {
      result = await scoreBookmarkAgainstProject({
        safety,
        project: localProject,
        outcomes: summary.outcomeGoals,
        bookmarkedAt: bookmark.createdAt,
      });
    } catch (e) {
      if (e instanceof LlmQuotaError) throw e;
      console.warn(`[resurface] scoring failed ${repoRow.owner}/${repoRow.name} → ${project.slug}`, e);
      continue;
    }
    if (result.kind === "error") continue;

    await db.insert(schema.resurfaceAttempts).values({
      userId,
      repoId: bookmark.repoId,
      projectId: project.id,
      attemptedAt: new Date(),
      outcome: result.kind === "match" ? "matched" : "no-fit",
    }).onConflictDoUpdate({
      target: [
        schema.resurfaceAttempts.userId,
        schema.resurfaceAttempts.repoId,
        schema.resurfaceAttempts.projectId,
      ],
      set: {
        attemptedAt: new Date(),
        outcome: result.kind === "match" ? "matched" : "no-fit",
      },
    });

    if (result.kind !== "match") {
      void recordEvent(runId, userId, "triage_skip", `Resurface: ${repoRow.owner}/${repoRow.name} → ${project.slug} no fit`);
      continue;
    }

    if ((result.assessment.relevanceScore ?? 0) < 50) {
      void recordEvent(runId, userId, "triage_skip", `Resurface: ${repoRow.owner}/${repoRow.name} → ${project.slug} below score floor`);
      continue;
    }

    const writeup = renderWriteup(
      { owner: repoRow.owner, name: repoRow.name, url: repoRow.url },
      { oneLiner: "", safetyNotes: "", perProject: [result.assessment] },
      result.assessment,
      safety
    );
    await db.insert(schema.matches).values({
      userId,
      repoId: bookmark.repoId,
      projectId: project.id,
      runId,
      relevance: result.assessment.relevance,
      relevanceScore: result.assessment.relevanceScore,
      summary: result.assessment.summary,
      whyUseful: result.assessment.whyUseful,
      suggestedUse: result.assessment.suggestedUse,
      integrationApproach: result.assessment.integrationApproach,
      effortBand: result.assessment.effortBand ?? null,
      risks: result.assessment.risks,
      writeupMd: writeup,
      userStatus: "unread",
      createdAt: new Date(),
      sourceKind: bookmark.sourceKind,
      matchedOutcome: result.assessment.matchedOutcome,
      matchedOutcomeSource: result.assessment.matchedOutcomeSource,
      matchedOutcomeConfidence: result.assessment.matchedOutcomeConfidence,
      discoveryMode: "re-checked",
      resurfacedFromMatchId: bookmark.id,
    });
    created++;
    void recordEvent(
      runId,
      userId,
      "match",
      `Resurface match: ${repoRow.owner}/${repoRow.name} → ${project.slug} (${result.assessment.relevance} · ${result.assessment.relevanceScore})`,
    );
  }

  console.log(`[resurface] user=${userId} inserted ${created} resurface match(es) from ${candidates.length} pair(s)`);
  return created;
}

