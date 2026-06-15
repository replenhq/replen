import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

const KNOWN_FILE = join(homedir(), ".replen", "known-repos.json");

export type KnownRepos = {
  repos: string[];
  lastFullScanAt: string | null;
};

const EMPTY: KnownRepos = { repos: [], lastFullScanAt: null };

export async function readKnownRepos(): Promise<KnownRepos> {
  try {
    const parsed = JSON.parse(await readFile(KNOWN_FILE, "utf8")) as Partial<KnownRepos>;
    return {
      repos: Array.isArray(parsed.repos)
        ? parsed.repos.filter((r): r is string => typeof r === "string")
        : [],
      lastFullScanAt: typeof parsed.lastFullScanAt === "string" ? parsed.lastFullScanAt : null,
    };
  } catch {
    return { ...EMPTY };
  }
}

export async function mergeKnownRepos(newRepos: string[], didFullScan: boolean): Promise<void> {
  const cur = await readKnownRepos();
  const set = new Set(cur.repos);
  for (const r of newRepos) set.add(r);
  const next: KnownRepos = {
    repos: Array.from(set).sort(),
    lastFullScanAt: didFullScan ? new Date().toISOString() : cur.lastFullScanAt,
  };
  try {
    await mkdir(dirname(KNOWN_FILE), { recursive: true, mode: 0o700 });
    await writeFile(KNOWN_FILE, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  } catch {
  }
}
