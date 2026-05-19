import { readRunOrEnv } from "../analyzer/run-context";
import type { ProjectDep } from "./manifest-parser";

export type UpstreamHealth = {
  ecosystem: ProjectDep["ecosystem"];
  depName: string;
  githubFullName: string | null;
  lastPushIso: string | null;
  archived: boolean;
  stars: number | null;
  daysSinceLastPush: number | null;
  verdict: "fresh" | "stale" | "dead" | "archived" | "unresolved";
  verdictReason: string;
};

const STALE_DAYS = parseInt(process.env.PRUNE_STALE_DAYS ?? "270", 10);
const DEAD_DAYS = parseInt(process.env.PRUNE_DEAD_DAYS ?? "540", 10);

const HTTP_TIMEOUT_MS = 6000;

export const PROBE_CONCURRENCY = 5;

export async function probeDepHealth(dep: ProjectDep): Promise<UpstreamHealth> {
  const fullName = await resolveGithub(dep);
  if (!fullName) {
    return unresolved(dep, "no GitHub URL on the package registry");
  }
  const ghHealth = await fetchGhActivity(fullName);
  if (!ghHealth) {
    return unresolved(dep, `GitHub lookup failed for ${fullName}`);
  }
  if (ghHealth.archived) {
    return finalise(dep, fullName, ghHealth, "archived", "upstream repo is archived");
  }
  if (!ghHealth.lastPushIso) {
    return finalise(dep, fullName, ghHealth, "unresolved", "no last-push timestamp available");
  }
  const daysSince = Math.floor((Date.now() - new Date(ghHealth.lastPushIso).getTime()) / (1000 * 60 * 60 * 24));
  if (daysSince >= DEAD_DAYS) {
    return finalise(dep, fullName, ghHealth, "dead", `no push in ${daysSince} days`);
  }
  if (daysSince >= STALE_DAYS) {
    return finalise(dep, fullName, ghHealth, "stale", `no push in ${daysSince} days`);
  }
  return finalise(dep, fullName, ghHealth, "fresh", `last push ${daysSince}d ago`);
}

function unresolved(dep: ProjectDep, reason: string): UpstreamHealth {
  return {
    ecosystem: dep.ecosystem,
    depName: dep.name,
    githubFullName: null,
    lastPushIso: null,
    archived: false,
    stars: null,
    daysSinceLastPush: null,
    verdict: "unresolved",
    verdictReason: reason,
  };
}

function finalise(
  dep: ProjectDep,
  fullName: string,
  gh: { lastPushIso: string | null; archived: boolean; stars: number | null },
  verdict: UpstreamHealth["verdict"],
  reason: string,
): UpstreamHealth {
  return {
    ecosystem: dep.ecosystem,
    depName: dep.name,
    githubFullName: fullName,
    lastPushIso: gh.lastPushIso,
    archived: gh.archived,
    stars: gh.stars,
    daysSinceLastPush: gh.lastPushIso
      ? Math.floor((Date.now() - new Date(gh.lastPushIso).getTime()) / (1000 * 60 * 60 * 24))
      : null,
    verdict,
    verdictReason: reason,
  };
}

async function resolveGithub(dep: ProjectDep): Promise<string | null> {
  switch (dep.ecosystem) {
    case "npm":
      return resolveNpm(dep.name);
    case "python":
      return resolvePyPI(dep.name);
    case "cargo":
      return resolveCratesIo(dep.name);
    case "go":
      return resolveGoMod(dep.name);
  }
}

async function resolveNpm(pkg: string): Promise<string | null> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`;
  const json = await fetchJson<{ repository?: string | { url?: string } }>(url);
  if (!json) return null;
  const repoField = json.repository;
  const raw = typeof repoField === "string" ? repoField : repoField?.url;
  return extractGithubFullName(raw);
}

async function resolvePyPI(pkg: string): Promise<string | null> {
  const url = `https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`;
  const json = await fetchJson<{ info?: { home_page?: string; project_urls?: Record<string, string> } }>(url);
  if (!json?.info) return null;
  const urls = json.info.project_urls ?? {};
  for (const key of ["Source", "Source Code", "Code", "Repository", "GitHub", "Homepage", "Home"]) {
    const candidate = urls[key];
    const full = extractGithubFullName(candidate);
    if (full) return full;
  }
  return extractGithubFullName(json.info.home_page);
}

async function resolveCratesIo(pkg: string): Promise<string | null> {
  const url = `https://crates.io/api/v1/crates/${encodeURIComponent(pkg)}`;
  const json = await fetchJson<{ crate?: { repository?: string; homepage?: string } }>(url);
  if (!json?.crate) return null;
  return extractGithubFullName(json.crate.repository) ?? extractGithubFullName(json.crate.homepage);
}

async function resolveGoMod(modulePath: string): Promise<string | null> {
  if (modulePath.startsWith("github.com/")) {
    const parts = modulePath.split("/");
    if (parts.length >= 3) return `${parts[1]}/${parts[2]}`;
  }
  return null;
}

function extractGithubFullName(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = input.trim();
  s = s.replace(/^git\+/, "");
  s = s.replace(/^git:\/\//, "https://");
  s = s.replace(/^ssh:\/\/git@/, "https://");
  s = s.replace(/^git@/, "https://");
  const m = s.match(/(?:github\.com[:/]|github:)([\w.-]+)\/([\w.-]+)/i);
  if (!m) return null;
  const owner = m[1];
  const name = m[2].replace(/\.git$/, "");
  return `${owner}/${name}`;
}

async function fetchGhActivity(fullName: string): Promise<{ lastPushIso: string | null; archived: boolean; stars: number | null } | null> {
  const token = readRunOrEnv("githubToken", "GITHUB_TOKEN");
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "replen/0.1",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const json = await fetchJson<{ pushed_at?: string; archived?: boolean; stargazers_count?: number }>(
    `https://api.github.com/repos/${fullName}`,
    headers,
  );
  if (!json) return null;
  return {
    lastPushIso: typeof json.pushed_at === "string" ? json.pushed_at : null,
    archived: !!json.archived,
    stars: typeof json.stargazers_count === "number" ? json.stargazers_count : null,
  };
}

async function fetchJson<T>(url: string, headers: Record<string, string> = {}): Promise<T | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { ...headers, accept: headers.Accept ?? "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function mapWithConcurrency<I, O>(
  items: I[],
  concurrency: number,
  fn: (item: I) => Promise<O>,
): Promise<O[]> {
  const out: O[] = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

export type DepHealthCache = {
  generatedAt: string;
  entries: Record<string, UpstreamHealth>;
};

export function cacheKey(ecosystem: ProjectDep["ecosystem"], name: string): string {
  return `${ecosystem}:${name.toLowerCase()}`;
}

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export function needsHealthRefresh(args: {
  depHealthJson: string | null;
  depHealthGeneratedAt: Date | null;
}): { regen: boolean; reason: string } {
  if (!args.depHealthJson) return { regen: true, reason: "no-cache" };
  if (!args.depHealthGeneratedAt) return { regen: true, reason: "no-timestamp" };
  const age = Date.now() - args.depHealthGeneratedAt.getTime();
  if (age > CACHE_TTL_MS) return { regen: true, reason: "stale-7d" };
  return { regen: false, reason: "fresh" };
}
