export type SolidSignals = {
  centroidCos: number | null;
  anchorCos: number | null;
  matchedFacet: string | null;
  repoShape: string | null;
  source: string | null;
  depMatch: boolean;
  covered: boolean;
  coveredByDeps: boolean;
};

export type SolidThresholds = { hiCentroid: number; hiAnchor: number; modCentroid: number; modAnchor: number };
export const DEFAULT_SOLID: SolidThresholds = { hiCentroid: 0.52, hiAnchor: 0.46, modCentroid: 0.46, modAnchor: 0.40 };

const FEED = /^(health-watch|security-watch|stack-watch|spec-watch|release)/i;
const bypass = (s: SolidSignals) => s.depMatch || FEED.test(s.source ?? "");
const postureOk = (s: SolidSignals) => s.repoShape == null || s.repoShape === "library";

export function isSolid(s: SolidSignals, t: SolidThresholds = DEFAULT_SOLID): boolean {
  if (bypass(s)) return true;
  if (s.covered || s.coveredByDeps) return false;
  if (s.centroidCos == null && s.anchorCos == null) return true;
  const hi = (s.centroidCos != null && s.centroidCos >= t.hiCentroid) || (s.anchorCos != null && s.anchorCos >= t.hiAnchor);
  if (hi) return true;
  const mod = (s.centroidCos != null && s.centroidCos >= t.modCentroid) || (s.anchorCos != null && s.anchorCos >= t.modAnchor);
  return mod && s.matchedFacet != null && postureOk(s);
}

export const SUPERSEDED: Record<string, string> = {
  bull: "bullmq", "sqlite-vss": "sqlite-vec", moment: "dayjs", request: "got",
  "node-sass": "sass", "@ffmpeg-installer/ffmpeg": "ffmpeg-static", tslint: "eslint",
  enzyme: "@testing-library/react", "babel-eslint": "@babel/eslint-parser",
};
const normDep = (s: string) => s.toLowerCase().replace(/^@[^/]+\//, "").replace(/[^a-z0-9.-]/g, "");

export function coveredByDeps(candidateName: string, ownedDeps: Set<string>): boolean {
  const n = normDep(candidateName);
  if (ownedDeps.has(n)) return true;
  const succ = SUPERSEDED[n];
  return !!succ && ownedDeps.has(normDep(succ));
}

export const normOwnedDep = normDep;
