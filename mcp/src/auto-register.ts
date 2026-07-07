import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import type { ApiConfig } from "./api.js";

const KNOWN_FILE = join(homedir(), ".replen", "known-repos.json");
const POST_TIMEOUT_MS = 4000;

type KnownRepos = { repos: string[]; lastFullScanAt: string | null };

export function autoRegisterCwdRepoInBackground(cfg: ApiConfig): void {
  void autoRegisterCwdRepo(cfg).catch((e) => {
    console.error(`[replen-mcp] repo auto-register skipped: ${e instanceof Error ? e.message : e}`);
  });
}

async function autoRegisterCwdRepo(cfg: ApiConfig): Promise<void> {
  const gfn = cfg.defaultRepo;
  if (!gfn) return;

  const known = await readKnownRepos();
  const knownSet = new Set(known.repos.map((r) => r.toLowerCase()));
  if (knownSet.has(gfn.toLowerCase())) return;

  const ok = await postProjectBulk(cfg, gfn, cfg.repoToplevel);
  if (ok) await mergeKnownRepo(known, gfn);
}

export function deriveSlug(gfn: string): string {
  const name = (gfn.split("/").pop() ?? gfn).toLowerCase();
  const cleaned = name
    .replace(/[^a-z0-9_-]/g, "-")
    .slice(0, 80)
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "");
  return cleaned.length > 0 ? cleaned : "repo";
}

async function postProjectBulk(cfg: ApiConfig, gfn: string, localPath: string | null): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetch(`${cfg.baseUrl}/api/projects/bulk`, {
      method: "POST",
      headers: { "x-digest-token": cfg.token, "content-type": "application/json" },
      body: JSON.stringify({
        projects: [
          {
            slug: deriveSlug(gfn),
            githubFullName: gfn,
            name: gfn.split("/").pop() ?? gfn,
            ...(localPath ? { localPath } : {}),
          },
        ],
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

async function readKnownRepos(): Promise<KnownRepos> {
  try {
    const parsed = JSON.parse(await readFile(KNOWN_FILE, "utf8")) as Partial<KnownRepos>;
    return {
      repos: Array.isArray(parsed.repos)
        ? parsed.repos.filter((r): r is string => typeof r === "string")
        : [],
      lastFullScanAt: typeof parsed.lastFullScanAt === "string" ? parsed.lastFullScanAt : null,
    };
  } catch {
    return { repos: [], lastFullScanAt: null };
  }
}

async function mergeKnownRepo(cur: KnownRepos, gfn: string): Promise<void> {
  const set = new Set(cur.repos);
  set.add(gfn);
  const next: KnownRepos = { repos: Array.from(set).sort(), lastFullScanAt: cur.lastFullScanAt };
  try {
    await mkdir(dirname(KNOWN_FILE), { recursive: true, mode: 0o700 });
    await writeFile(KNOWN_FILE, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  } catch {
  }
}
