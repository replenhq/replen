import { execSync } from "node:child_process";
import { discoverProjects, type DiscoveredProject } from "./discover-projects.js";
import { readKnownRepos, mergeKnownRepos } from "./known-repos.js";
import {
  rootsFromClaudeJson,
  rootsFromConfig,
  rootsFromEnv,
  rootsFromHardcoded,
} from "./discover-roots.js";

const FULL_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;

const POST_TIMEOUT_MS = 4000;

type AutoRegisterOptions = {
  token: string;
  base: string;
};

export async function autoRegisterNewRepos(opts: AutoRegisterOptions): Promise<void> {
  const known = await readKnownRepos();
  const knownSet = new Set(known.repos.map((r) => r.toLowerCase()));
  const scanDue = isFullScanDue(known.lastFullScanAt);

  const byFullName = new Map<string, DiscoveredProject>();

  const cwdRoot = repoRootForCwd();
  if (cwdRoot) {
    for (const p of safeDiscover([cwdRoot])) {
      if (p.githubFullName) byFullName.set(p.githubFullName, p);
    }
  }

  if (scanDue) {
    const roots = await resolveScanRoots();
    if (roots.length > 0) {
      for (const p of safeDiscover(roots)) {
        if (p.githubFullName) byFullName.set(p.githubFullName, p);
      }
    }
  }

  const fresh = Array.from(byFullName.values()).filter(
    (p) => p.githubFullName && !knownSet.has(p.githubFullName.toLowerCase()),
  );

  if (fresh.length === 0) {
    if (scanDue) await mergeKnownRepos([], true);
    return;
  }

  const ok = await postProjectsBulk(opts.base, opts.token, fresh);
  if (ok) {
    await mergeKnownRepos(
      fresh.map((p) => p.githubFullName as string),
      scanDue,
    );
  } else if (scanDue) {
    await mergeKnownRepos([], true);
  }
}

function isFullScanDue(lastFullScanAt: string | null): boolean {
  if (!lastFullScanAt) return true;
  const t = Date.parse(lastFullScanAt);
  if (Number.isNaN(t)) return true;
  return Date.now() - t > FULL_SCAN_INTERVAL_MS;
}

function repoRootForCwd(): string | null {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 1500,
    }).trim();
    return top || null;
  } catch {
    return null;
  }
}

async function resolveScanRoots(): Promise<string[]> {
  const fromConfig = await rootsFromConfig();
  return Array.from(
    new Set<string>([
      ...fromConfig,
      ...rootsFromEnv(),
      ...rootsFromClaudeJson(),
      ...rootsFromHardcoded(),
    ]),
  );
}

function safeDiscover(roots: string[]): DiscoveredProject[] {
  try {
    return discoverProjects(roots).projects;
  } catch {
    return [];
  }
}

async function postProjectsBulk(
  base: string,
  token: string,
  projects: DiscoveredProject[],
): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/api/projects/bulk`, {
      method: "POST",
      headers: {
        "x-digest-token": token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projects: projects.map((p) => ({
          slug: p.slug,
          githubFullName: p.githubFullName,
          name: p.name,
          tags: p.tags,
          primaryLanguage: p.primaryLanguage ?? undefined,
          localPath: p.localPath,
        })),
      }),
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
