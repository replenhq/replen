import { readConfig, writeConfig } from "./config.js";
import { discoverProjects, type DiscoveredProject, type DiscoveryResult } from "./discover-projects.js";
import {
  promptForRoot,
  rootsFromClaudeJson,
  rootsFromConfig,
  rootsFromCwdWalkUp,
  rootsFromEnv,
  rootsFromFlag,
  rootsFromHardcoded,
  type RootSource,
} from "./discover-roots.js";

type BulkResponse = {
  ok?: boolean;
  created?: number;
  updated?: number;
  total?: number;
  error?: string;
};

type SyncOptions = {
  token: string;
  base: string;
  explicitRoots?: string[];
  onlyRepos?: string[];
};

export async function syncDiscoveredProjects({
  token,
  base,
  explicitRoots = [],
  onlyRepos,
}: SyncOptions): Promise<{
  discovered: number;
  created: number;
  updated: number;
}> {
  const { result, source, prompted } = await resolveAndWalk(explicitRoots);

  if (onlyRepos !== undefined) {
    const allow = new Set(onlyRepos);
    result.projects = result.projects.filter((p) => allow.has(p.localPath));
  }

  reportDiscovery(result, source);

  if (result.projects.length === 0) {
    console.log(`  · No git repos with GitHub remotes were found. Run \`npx replen sync-projects --root <path>\` to point at a specific dir, or set REPLEN_PROJECT_ROOTS=...`);
    return { discovered: 0, created: 0, updated: 0 };
  }

  if (prompted) {
    await persistRoots(result.scannedRoots);
  }

  const isLocalBase = (() => {
    try { const h = new URL(base).hostname; return h === "localhost" || h === "127.0.0.1" || h === "::1"; }
    catch { return false; }
  })();
  const payload = {
    projects: result.projects.map((p) => ({
      slug: p.slug,
      githubFullName: p.githubFullName,
      name: p.name,
      tags: p.tags,
      primaryLanguage: p.primaryLanguage ?? undefined,
      localPath: isLocalBase ? p.localPath : undefined,
    })),
  };

  let res: Response;
  try {
    res = await fetch(`${base}/api/projects/bulk`, {
      method: "POST",
      headers: {
        "x-digest-token": token,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.warn(`  ✗ Failed to reach ${base}/api/projects/bulk: ${(e as Error).message}`);
    console.warn(`    Skipping project registration. Run \`npx replen sync-projects\` later to retry.`);
    return { discovered: result.projects.length, created: 0, updated: 0 };
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    console.warn(`  ✗ Project registration failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    return { discovered: result.projects.length, created: 0, updated: 0 };
  }
  const body = (await res.json()) as BulkResponse;
  const created = body.created ?? 0;
  const updated = body.updated ?? 0;
  if (created > 0 || updated > 0) {
    const parts: string[] = [];
    if (created > 0) parts.push(`${created} new`);
    if (updated > 0) parts.push(`${updated} updated`);
    console.log(`  ✓ Registered with Replen: ${parts.join(", ")}`);
  } else {
    console.log(`  · All ${result.projects.length} projects already up to date with Replen`);
  }
  return { discovered: result.projects.length, created, updated };
}

export async function resolveAndWalk(explicitRoots: string[]): Promise<{
  result: DiscoveryResult;
  source: RootSource;
  prompted: boolean;
}> {
  const ordered: Array<{ source: RootSource; roots: () => Promise<string[]> | string[] }> = [
    { source: "flag", roots: () => rootsFromFlag(explicitRoots) },
    { source: "env", roots: () => rootsFromEnv() },
    { source: "config", roots: () => rootsFromConfig() },
  ];
  for (const { source, roots } of ordered) {
    const r = await roots();
    if (r.length > 0) {
      const result = discoverProjects(r);
      return { result, source, prompted: false };
    }
  }

  const inferred = Array.from(new Set([
    ...rootsFromCwdWalkUp(),
    ...rootsFromClaudeJson(),
    ...rootsFromHardcoded(),
  ]));
  if (inferred.length > 0) {
    const result = discoverProjects(inferred);
    if (result.projects.length > 0) {
      return { result, source: pickInferredSource(inferred), prompted: false };
    }
  }

  const chosen = await promptForRoot();
  if (!chosen) {
    return {
      result: { projects: [], nonGithubSkipped: 0, scannedRoots: inferred },
      source: "prompt",
      prompted: true,
    };
  }
  const result = discoverProjects([chosen]);
  return { result, source: "prompt", prompted: true };
}

function pickInferredSource(roots: string[]): RootSource {
  if (rootsFromCwdWalkUp().some((r) => roots.includes(r))) return "cwd";
  if (rootsFromClaudeJson().some((r) => roots.includes(r))) return "claude-json";
  return "hardcoded";
}

function reportDiscovery(result: DiscoveryResult, source: RootSource): void {
  const sourceLabel: Record<RootSource, string> = {
    flag: "from --root flag",
    env: "from REPLEN_PROJECT_ROOTS env",
    config: "from saved config",
    cwd: "via cwd walk-up",
    "claude-json": "via Claude Code's tracked projects",
    hardcoded: "via conventional ~/github, ~/code, ~/projects",
    prompt: "you specified",
  };
  console.log(`  · Scanning ${result.scannedRoots.length} root(s) (${sourceLabel[source]}):`);
  for (const r of result.scannedRoots.slice(0, 5)) {
    console.log(`      ${r}`);
  }
  if (result.scannedRoots.length > 5) {
    console.log(`      … and ${result.scannedRoots.length - 5} more`);
  }
  if (result.projects.length === 0) return;

  console.log(`  ✓ Found ${result.projects.length} git repo(s) with GitHub remotes:`);
  for (const p of result.projects.slice(0, 5)) {
    const sampleTags = p.tags.slice(0, 3).join(", ") || "(no auto-tags)";
    const localHint = pathHint(p);
    console.log(`      • ${p.githubFullName} ${localHint}  →  ${sampleTags}`);
  }
  if (result.projects.length > 5) {
    console.log(`      … and ${result.projects.length - 5} more`);
  }
  if (result.nonGithubSkipped > 0) {
    console.log(`  · Skipped ${result.nonGithubSkipped} local repo(s) without a GitHub remote (nothing to match against)`);
  }
}

function pathHint(p: DiscoveredProject): string {
  const repoName = (p.githubFullName ?? "").split("/")[1] ?? "";
  const dirName = p.localPath.split("/").pop() ?? "";
  if (!repoName || dirName.toLowerCase() === repoName.toLowerCase()) return "";
  const home = process.env.HOME ?? "";
  const display = home && p.localPath.startsWith(home) ? "~" + p.localPath.slice(home.length) : p.localPath;
  return ` (at ${display})`;
}

async function persistRoots(roots: string[]): Promise<void> {
  const cfg = await readConfig();
  if (!cfg) return;
  if (cfg.projectRoots && cfg.projectRoots.length > 0) return;
  await writeConfig({ ...cfg, projectRoots: roots });
}

export async function previewDiscovery(explicitRoots: string[] = []): Promise<DiscoveryResult> {
  const { result } = await resolveAndWalk(explicitRoots);
  return result;
}
