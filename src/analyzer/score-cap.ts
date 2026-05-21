import type { ProjectAssessment } from "./reason";

export type RepoFlags = {
  noLicense: boolean;
  alpha: boolean;
  dormant: boolean;
  hasCitation: boolean;
};

type SafetyLike = {
  meta: { stars: number | null; license: string | null };
  daysSincePush: number;
  readmeMd: string;
};

const ALPHA_PATTERN =
  /\b(alpha(?:\s*release)?|beta\s*release|pre-?release|experimental|work[-\s]?in[-\s]?progress|early[-\s]stage|under\s+(?:heavy\s+|active\s+)?development|not\s+production[-\s]ready|do\s+not\s+use\s+in\s+production)\b/i;

const NO_LICENSE_PATTERN = /^(no\s*license|noassertion|none|null|unknown)$/i;

export function detectAlpha(readme: string, description?: string | null): boolean {
  const head = readme.slice(0, 4000);
  if (ALPHA_PATTERN.test(head)) return true;
  if (description && ALPHA_PATTERN.test(description)) return true;
  return false;
}

export function detectNoLicense(license: string | null): boolean {
  if (!license) return true;
  return NO_LICENSE_PATTERN.test(license.trim());
}

export function detectCitation(writeup: string): boolean {
  const backticked = [...writeup.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
  return backticked.some((s) => {
    if (s.length < 2) return false;
    if (s.includes("/")) return true;
    if (/\.[A-Za-z]{1,5}$/.test(s)) return true;
    if (/\(\s*\)?/.test(s)) return true;
    if (/[a-z][A-Z]/.test(s)) return true;
    if (/-/.test(s) && s.length > 4) return true;
    return false;
  });
}

export function computeRepoFlags(safety: SafetyLike, writeup: string): RepoFlags {
  const stars = safety.meta.stars ?? 0;
  return {
    noLicense: detectNoLicense(safety.meta.license),
    alpha: detectAlpha(safety.readmeMd),
    dormant: stars < 50 && safety.daysSincePush > 180,
    hasCitation: detectCitation(writeup),
  };
}

export type ScoreCapResult = {
  score: number;
  relevance: "high" | "medium" | "general-awareness";
  demotions: string[];
};

export function applyScoreCap(args: {
  rawScore: number;
  rawRelevance: ProjectAssessment["relevance"];
  approach: ProjectAssessment["integrationApproach"];
  flags: RepoFlags;
}): ScoreCapResult {
  let cap = 100;
  const demotions: string[] = [];
  const push = (cause: string, c: number) => {
    if (c < cap) {
      cap = c;
      demotions.push(`${cause} → cap ${c}`);
    } else {
      demotions.push(`${cause} → would-cap ${c}`);
    }
  };

  if (args.rawScore >= 80 && !args.flags.hasCitation) {
    push("no-grounded-citation", 70);
  }

  if (args.approach === "depend-on-it" || args.approach === "vendor") {
    if (args.flags.noLicense) push("no-license-on-full-adoption", 55);
    if (args.flags.alpha) push("alpha-on-full-adoption", 55);
    if (args.flags.dormant) push("dormant-on-full-adoption", 50);
  } else if (args.approach === "cherry-pick") {
    if (args.flags.noLicense) push("no-license-on-cherry-pick", 65);
  }

  const score = Math.min(args.rawScore, cap);
  const relevance =
    score >= 80 ? "high" : score >= 50 ? "medium" : "general-awareness";
  return { score, relevance, demotions };
}
