import type { RepoShape } from "../fetchers/repo-shape";

export type EligibilityInput = {
  primaryLanguage: string | null;
  repoShape: RepoShape | null;
  postedAt: Date | null;
  createdAt?: Date | null;
  score: number | null;
  source: string;
  owner?: string | null;
  name?: string | null;
};

export type EligibilityContext = {
  detectedLanguages: string | null;
  knownDeps?: Set<string> | null;
};

export type EligibilityVerdict =
  | { eligible: true; forceApproach?: never; reason?: never }
  | { eligible: false; reason: string; forceApproach?: never }
  | { eligible: true; forceApproach: "cleanroom-rebuild"; reason: string };

const FRESHNESS_FLOOR_DAYS = Math.max(0, parseInt(process.env.REPLEN_FRESHNESS_FLOOR_DAYS ?? "5", 10) || 5);
const FRESHNESS_FLOOR_STARS = Math.max(0, parseInt(process.env.REPLEN_FRESHNESS_FLOOR_STARS ?? "50", 10) || 50);

const LANGUAGE_FAMILY: Record<string, string> = {
  typescript: "ts-js",
  javascript: "ts-js",
  jsx: "ts-js",
  tsx: "ts-js",
  c: "c",
  "c++": "c",
};

function familyOf(lang: string | null | undefined): string {
  if (!lang) return "";
  const k = lang.trim().toLowerCase();
  return LANGUAGE_FAMILY[k] ?? k;
}

export function checkEligibility(
  c: EligibilityInput,
  ctx: EligibilityContext,
): EligibilityVerdict {
  const shape = c.repoShape ?? "unknown";

  if (ctx.knownDeps && ctx.knownDeps.size > 0) {
    const owner = c.owner?.toLowerCase();
    const name = c.name?.toLowerCase();
    if ((owner && ctx.knownDeps.has(owner)) || (name && ctx.knownDeps.has(name))) {
      return { eligible: false, reason: "already in your manifests" };
    }
  }

  if (shape === "aggregator") {
    return { eligible: false, reason: "aggregator (platform / awesome-list / SDK suite)" };
  }

  if (shape === "tutorial") {
    return { eligible: false, reason: "tutorial / learning material" };
  }
  if (shape === "template") {
    return { eligible: false, reason: "starter template / boilerplate" };
  }

  const isFeedCandidate =
    c.source.startsWith("stack-watch:") ||
    c.source.startsWith("spec-watch:") ||
    c.source.startsWith("health-watch:") ||
    c.source.startsWith("security-watch:");
  const birth = c.createdAt ?? c.postedAt;
  if (!isFeedCandidate && birth && (c.score ?? 0) < FRESHNESS_FLOOR_STARS) {
    const ageDays = (Date.now() - birth.getTime()) / (24 * 3600 * 1000);
    if (ageDays < FRESHNESS_FLOOR_DAYS) {
      return { eligible: false, reason: `too fresh (${Math.round(ageDays)}d old, <${FRESHNESS_FLOOR_STARS}★)` };
    }
  }

  const detected = (ctx.detectedLanguages ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (c.primaryLanguage && detected.length > 0 && shape === "library") {
    const candFamily = familyOf(c.primaryLanguage);
    const projectFamilies = new Set(detected.map((l) => familyOf(l)));
    if (candFamily && !projectFamilies.has(candFamily)) {
      return {
        eligible: true,
        forceApproach: "cleanroom-rebuild",
        reason: `language mismatch (${c.primaryLanguage} vs ${detected.slice(0, 3).join("/")}) → idea-only`,
      };
    }
  }

  return { eligible: true };
}

export function summariseDrops(drops: Array<{ reason: string }>): string[] {
  const byReason = new Map<string, number>();
  for (const d of drops) {
    byReason.set(d.reason, (byReason.get(d.reason) ?? 0) + 1);
  }
  return [...byReason.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${count}× ${reason}`);
}

export type PruneVerdict = {
  matchId: number;
  action: "drop" | "replace" | "keep";
  prunedDepName: string;
  replacementName: string | null;
  relevanceScore: number;
};

export type CrossMatchConflict = {
  loserMatchId: number;
  reason: string;
};

export function detectPruneConflicts(prunes: PruneVerdict[]): CrossMatchConflict[] {
  const conflicts: CrossMatchConflict[] = [];
  const dropping = new Map<string, PruneVerdict>();
  const replacingWith = new Map<string, PruneVerdict[]>();
  for (const p of prunes) {
    if (p.action === "drop") {
      const key = p.prunedDepName.toLowerCase();
      const existing = dropping.get(key);
      if (!existing || p.relevanceScore > existing.relevanceScore) dropping.set(key, p);
    } else if (p.action === "replace" && p.replacementName) {
      const key = p.replacementName.toLowerCase();
      const list = replacingWith.get(key) ?? [];
      list.push(p);
      replacingWith.set(key, list);
    }
  }
  for (const [pkg, dropMatch] of dropping) {
    const replacers = replacingWith.get(pkg);
    if (!replacers || replacers.length === 0) continue;
    for (const r of replacers) {
      if (dropMatch.relevanceScore >= r.relevanceScore) {
        conflicts.push({
          loserMatchId: r.matchId,
          reason: `contradicts match #${dropMatch.matchId} which flags ${pkg} as dead (drop)`,
        });
      } else {
        conflicts.push({
          loserMatchId: dropMatch.matchId,
          reason: `contradicts match #${r.matchId} which suggests ${pkg} as a maintained replacement`,
        });
      }
    }
  }
  return conflicts;
}
