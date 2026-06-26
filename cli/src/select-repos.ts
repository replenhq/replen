import { createInterface } from "node:readline/promises";
import { previewDiscovery } from "./sync-projects.js";

export type RepoScope = { onlyRepos?: string[] };

export async function chooseRepoScope(): Promise<RepoScope> {
  let projects: Array<{ githubFullName: string | null; localPath: string }> = [];
  try {
    const result = await previewDiscovery([]);
    projects = result.projects;
  } catch {
    return {};
  }

  if (projects.length === 0) return {};
  if (!process.stdin.isTTY) return {};
  if (projects.length === 1) return {};

  const home = process.env.HOME ?? "";
  const label = (p: { githubFullName: string | null; localPath: string }) => {
    const disp = home && p.localPath.startsWith(home) ? "~" + p.localPath.slice(home.length) : p.localPath;
    return p.githubFullName ? `${p.githubFullName}  (${disp})` : disp;
  };

  console.log("");
  console.log(`  Replen found ${projects.length} repos it can work with.`);
  console.log("  Replen works best across all of them — that's how it spots a tool you");
  console.log("  use in one project that fits another. You can also start with a subset.");
  console.log("");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const choice = (
      await rl.question("  Include  [A]ll (default) · [s]elect a subset · [n]one for now? ")
    )
      .trim()
      .toLowerCase();

    if (choice === "" || choice === "a" || choice === "all") {
      return {};
    }
    if (choice === "n" || choice === "none") {
      console.log("  · None for now. Run `npx replen sync-projects` anytime to add them.");
      return { onlyRepos: [] };
    }

    console.log("");
    projects.forEach((p, i) => console.log(`    ${String(i + 1).padStart(2)}. ${label(p)}`));
    console.log("");
    const spec = (
      await rl.question("  Numbers to include (e.g. 1,3,5 or 1-4,7), blank = all: ")
    ).trim();

    if (spec === "") return {};
    const picked = parseSelection(spec, projects.length);
    if (picked.size === 0) {
      console.log("  · Nothing parsed from that — including all.");
      return {};
    }
    const onlyRepos = projects.filter((_, i) => picked.has(i + 1)).map((p) => p.localPath);
    console.log(`  ✓ Including ${onlyRepos.length} of ${projects.length} repos.`);
    return { onlyRepos };
  } catch {
    return {};
  } finally {
    rl.close();
  }
}

export function parseSelection(spec: string, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const range = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      let lo = parseInt(range[1], 10);
      let hi = parseInt(range[2], 10);
      if (lo > hi) [lo, hi] = [hi, lo];
      for (let n = lo; n <= hi; n++) if (n >= 1 && n <= max) out.add(n);
      continue;
    }
    const single = token.match(/^\d+$/);
    if (single) {
      const n = parseInt(token, 10);
      if (n >= 1 && n <= max) out.add(n);
    }
  }
  return out;
}
