import { readdirSync, existsSync } from "node:fs";
import { apiGet, apiPost, loadConfigOrExit } from "./api.js";
import { configPath } from "./config.js";

function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

function getFlag(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i < 0 || i === argv.length - 1) return undefined;
  return argv[i + 1];
}

export async function runRun(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  try {
    const r = await apiPost<{ ok: boolean; status: string; reason?: string; runId?: number }>(
      cfg,
      "/api/mcp/run-now",
      {},
    );
    if (json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (r.ok) {
      console.log("✓ Pipeline started. Tail progress with `replen progress`.");
    } else if (r.status === "in_flight") {
      console.log(`A run is already in flight (run #${r.runId}). Tail it with \`replen progress\`.`);
    } else if (r.status === "rate_limited") {
      console.log(`Rate-limited: ${r.reason}. Try again in a minute.`);
    } else {
      console.log(`✗ ${r.reason ?? "unknown error"}`);
    }
  } catch (e) {
    handleApiError(e);
  }
}

export async function runProgress(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  type Event = { id: number; kind: string; message: string };
  type Status = {
    inFlight: boolean;
    runId?: number;
    candidates?: number;
    matches?: number;
    phase?: string;
    pausedReason?: string | null;
    events?: Event[];
  };

  let since = 0;
  let firstTick = true;
  while (true) {
    let status: Status;
    try {
      status = await apiGet<Status>(cfg, "/api/mcp/status", since ? { since } : undefined);
    } catch (e) {
      handleApiError(e);
      return;
    }
    if (json) {
      console.log(JSON.stringify(status));
    } else {
      if (firstTick) {
        const phase = status.phase ?? "unknown";
        const tag = status.inFlight ? `running · phase=${phase}` : "idle";
        const counts = `${status.candidates ?? 0} candidates · ${status.matches ?? 0} matches`;
        console.log(`Run #${status.runId ?? "?"} · ${tag} · ${counts}`);
        firstTick = false;
      }
      for (const ev of status.events ?? []) {
        console.log(`${marker(ev.kind)} ${ev.message}`);
        if (ev.id > since) since = ev.id;
      }
    }
    if (!status.inFlight) {
      if (!json) {
        const quota = parseQuotaReason(status.pausedReason ?? null);
        if (quota) {
          console.log("");
          console.log(`✗ ${quota === "primary" ? "Primary" : "Sensitive"} LLM is out of credits.`);
          console.log("  Top up your API key's balance, or rotate to a different provider on /settings.");
          process.exitCode = 1;
        } else {
          console.log(`— done · ${status.matches ?? 0} matches · run #${status.runId ?? "?"}`);
        }
      }
      return;
    }
    await sleep(2500);
  }
}

export async function runFeed(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  const days = Number(getFlag(argv, "--days") ?? 2);
  const project = getFlag(argv, "--project");
  const relevance = getFlag(argv, "--relevance") ?? "high,medium";
  try {
    const r = await apiGet<{ days: number; count: number; matches: Match[] }>(cfg, "/api/mcp/today", {
      days,
      relevance,
      project,
    });
    if (json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (r.count === 0) {
      console.log(`No matches in the last ${r.days} day(s).`);
      return;
    }
    console.log(`${r.count} matches · last ${r.days} day(s):`);
    for (const m of r.matches) renderMatchLine(m);
  } catch (e) {
    handleApiError(e);
  }
}

export async function runSearch(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  const q = argv.filter((a) => !a.startsWith("--")).slice(1).join(" ").trim();
  if (q.length < 2) {
    console.error("Usage: replen search <query>");
    process.exit(1);
  }
  try {
    const r = await apiGet<{ count: number; matches: Match[] }>(cfg, "/api/mcp/search", { q });
    if (json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (!r.matches?.length) {
      console.log(`No results for "${q}".`);
      return;
    }
    console.log(`${r.count ?? r.matches.length} results for "${q}":`);
    for (const m of r.matches) renderMatchLine(m);
  } catch (e) {
    handleApiError(e);
  }
}

export async function runStarred(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  try {
    const r = await apiGet<{ count?: number; matches: Match[] }>(cfg, "/api/mcp/starred");
    if (json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (!r.matches?.length) {
      console.log("No starred matches.");
      return;
    }
    console.log(`${r.matches.length} starred:`);
    for (const m of r.matches) renderMatchLine(m, { showHandoff: true });
  } catch (e) {
    handleApiError(e);
  }
}

export async function runCheckNew(argv: string[]): Promise<void> {
  const hookMode = hasFlag(argv, "--hook");
  const json = hasFlag(argv, "--json");
  const repo = getFlag(argv, "--repo");

  const { readConfig } = await import("./config.js");
  const cfg = await readConfig();
  if (!cfg) {
    if (hookMode) return;
    console.error("Not signed in. Run `npx replen` first.");
    process.exit(1);
  }

  if (hookMode && !json) {
    const cwdRepo = await detectCwdRepo();
    if (!cwdRepo) {
      if (looksLikeProject()) {
        console.log("[Replen] This project has no git remote, so Replen can't scope or match against it. Mention to the user, briefly, as a footnote: 'By the way — this project isn't set up with Replen yet (no git remote), so I can't surface matches for it. Want me to scope it — init git, create the repo, write the docs, and add tags?'");
      }
      return;
    }
    const { autoRegisterNewRepos } = await import("./auto-register.js");
    const [, inv] = await Promise.all([
      autoRegisterNewRepos({ token: cfg.token, base: cfg.base }).catch(() => undefined),
      fetchInventoryStatus(cfg, cwdRepo),
    ]);
    if (inv?.displayText) {
      console.log("[Replen] Relay the following line to the user, verbatim, as a footnote at the very end of your first reply:");
      console.log(inv.displayText);
    }
    await selfMaintain(inv?.latestCliVersion ?? null);
    return;
  }

  type CheckNewResp = {
    hasNew: boolean;
    count: number;
    scopedTo: string | null;
    since: string;
    matches?: Array<{
      matchId: number;
      repo: string | null;
      project: string;
      relevance: string;
      relevanceScore: number | null;
      effortBand: string | null;
      oneLine: string;
    }>;
  };

  const query: Record<string, string | undefined> = {};
  if (repo !== undefined) query.repo = repo;

  let r: CheckNewResp;
  try {
    if (hookMode) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const url = new URL(cfg.base + "/api/mcp/check-new");
        if (query.repo !== undefined) url.searchParams.set("repo", query.repo);
        const res = await fetch(url, {
          headers: { "x-digest-token": cfg.token, accept: "application/json" },
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        r = (await res.json()) as CheckNewResp;
      } finally {
        clearTimeout(timer);
      }
    } else {
      r = await apiGet<CheckNewResp>(cfg, "/api/mcp/check-new", query);
    }
  } catch (e) {
    if (hookMode) {
      try {
        const { appendFile } = await import("node:fs/promises");
        await appendFile(
          configPath().replace(/config\.json$/, "check-new-hook.log"),
          `${new Date().toISOString()} ${(e as Error).message ?? String(e)}\n`,
        );
      } catch {
      }
      return;
    }
    handleApiError(e);
    return;
  }

  if (json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (!r.hasNew) {
    if (!hookMode) {
      const scope = r.scopedTo ? ` for ${r.scopedTo}` : "";
      console.log(`No new actionable matches${scope} since you last engaged.`);
      return;
    }
    const cwdRepo = await detectCwdRepo();
    if (!cwdRepo) return;
    try {
      const inv = await fetchInventoryStatus(cfg, cwdRepo);
      if (inv && inv.count > 0) {
        const top = inv.topRepo ? ` Top: ${inv.topRepo}${inv.topSimilarity ? ` (~${inv.topSimilarity}% match)` : ""}.` : "";
        console.log(`Replen has ${inv.count} candidate${inv.count === 1 ? "" : "s"} queued for ${cwdRepo}.${top} Run /replen for full triage.`);
      }
    } catch {
    }
    return;
  }

  const scope = r.scopedTo ?? "your projects";
  const banner = `Replen: ${r.count} new actionable match${r.count === 1 ? "" : "es"} for ${scope} since you last engaged.`;
  console.log(banner);
  console.log("");
  for (const m of r.matches ?? []) {
    const effort = m.effortBand ? ` · ${m.effortBand}` : "";
    const score = m.relevanceScore != null ? ` ${m.relevanceScore}` : "";
    const repoName = m.repo ?? "(no repo)";
    console.log(`  • ${repoName} (${m.relevance}${score}${effort})`);
    if (m.oneLine) console.log(`    ${m.oneLine}`);
  }
  console.log("");
  console.log("Open /replen (replen_match) for the full writeups.");
}

export async function runWatch(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  const noBell = hasFlag(argv, "--no-bell");
  const intervalSec = Math.max(30, Number(getFlag(argv, "--interval") ?? 300));
  const days = Number(getFlag(argv, "--days") ?? 2);
  const project = getFlag(argv, "--project");
  const relevance = getFlag(argv, "--relevance") ?? "high,medium";

  const seen = new Set<number>();
  let firstPass = true;

  if (!json) {
    const target = project ? ` · project=${project}` : "";
    console.log(`Watching for new ${relevance} matches${target} · poll every ${intervalSec}s · Ctrl-C to stop.`);
  }

  while (true) {
    let r: { days: number; count: number; matches: Match[] };
    try {
      r = await apiGet<{ days: number; count: number; matches: Match[] }>(cfg, "/api/mcp/today", {
        days,
        relevance,
        project,
      });
    } catch (e) {
      console.error(`✗ ${(e as Error).message ?? String(e)} (retrying in ${intervalSec}s)`);
      await sleep(intervalSec * 1000);
      continue;
    }

    const fresh: Match[] = [];
    for (const m of r.matches) {
      if (!seen.has(m.matchId)) {
        if (!firstPass) fresh.push(m);
        seen.add(m.matchId);
      }
    }

    if (json) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), new: fresh.length, matches: fresh }));
    } else if (fresh.length > 0) {
      const stamp = new Date().toISOString().slice(11, 19);
      console.log(`\n[${stamp}] ${fresh.length} new:`);
      for (const m of fresh) renderMatchLine(m);
      if (!noBell) process.stdout.write("\x07");
    } else if (firstPass) {
      console.log(`Baseline: ${seen.size} match(es) already in feed; will alert on anything new.`);
    }

    firstPass = false;
    await sleep(intervalSec * 1000);
  }
}

export async function runHandoff(argv: string[]): Promise<void> {
  const cfg = await loadConfigOrExit();
  const json = hasFlag(argv, "--json");
  const idStr = argv.filter((a) => !a.startsWith("--"))[1];
  const matchId = idStr ? parseInt(idStr, 10) : NaN;
  if (!Number.isInteger(matchId) || matchId <= 0) {
    console.error("Usage: replen handoff <matchId>");
    process.exit(1);
  }
  try {
    const r = await apiPost<{ ok: boolean; prUrl?: string; reason?: string }>(
      cfg,
      "/api/mcp/handoff",
      { matchId },
    );
    if (json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (r.ok && r.prUrl) {
      console.log(`✓ Opened handoff PR: ${r.prUrl}`);
    } else {
      console.log(`✗ ${r.reason ?? "unknown error"}`);
      process.exitCode = 1;
    }
  } catch (e) {
    handleApiError(e);
  }
}

type Match = {
  matchId: number;
  repo: string | null;
  url: string | null;
  project: string;
  relevance: string;
  relevanceScore: number | null;
  stars: number | null;
  language: string | null;
  license: string | null;
  summary: string;
  sourceKind: string;
  starred?: boolean;
  handoffPrUrl?: string | null;
};

function renderMatchLine(m: Match, opts: { showHandoff?: boolean } = {}): void {
  const score = m.relevanceScore != null ? `· ${m.relevanceScore}` : "";
  const stars = m.stars != null ? `· ${m.stars}★` : "";
  const lic = m.license ? `· ${m.license}` : "";
  const star = m.starred ? "★" : " ";
  const handoff = opts.showHandoff && m.handoffPrUrl ? `\n      PR: ${m.handoffPrUrl}` : "";
  const repo = m.repo ?? "(no repo)";
  console.log(`  ${star} #${m.matchId} ${repo} → ${m.project} · ${m.relevance}${score}${stars}${lic}${handoff}`);
}

function parseQuotaReason(reason: string | null): "primary" | "sensitive" | null {
  if (!reason) return null;
  if (reason.startsWith("llm-quota:primary")) return "primary";
  if (reason.startsWith("llm-quota:sensitive")) return "sensitive";
  return null;
}

function marker(kind: string): string {
  switch (kind) {
    case "match":
      return "✓";
    case "skip":
    case "triage_skip":
      return "·";
    case "error":
      return "✗";
    case "fetch_start":
    case "fetch_done":
      return "↓";
    case "reason":
      return "?";
    case "scan":
    default:
      return "›";
  }
}

function handleApiError(e: unknown): void {
  console.error(`✗ ${(e as Error).message ?? String(e)}`);
  process.exit(1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function detectCwdRepo(): Promise<string | null> {
  try {
    const { execSync } = await import("node:child_process");
    const url = execSync("git remote get-url origin", {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 1500,
    }).trim();
    const m = url.match(/(?:github\.com|github-[a-z0-9_-]+)[:/]([^/]+)\/([^/?#]+?)(?:\.git)?$/i);
    if (!m) return null;
    return `${m[1]}/${m[2]}`;
  } catch {
    return null;
  }
}

function looksLikeProject(): boolean {
  try {
    const manifests = ["package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod", "pom.xml", "build.gradle", "Gemfile", "composer.json", "pubspec.yaml"];
    if (manifests.some((m) => existsSync(m))) return true;
    if (["src", "lib", "app", "cmd", "pkg"].some((d) => existsSync(d))) return true;
    const codeExt = /\.(ts|tsx|js|jsx|py|rs|go|java|rb|php|c|cc|cpp|h|hpp|swift|kt|scala|sol|ex|clj)$/i;
    let codeFiles = 0;
    for (const e of readdirSync(".", { withFileTypes: true })) {
      if (e.isFile() && codeExt.test(e.name)) codeFiles++;
      if (codeFiles >= 2) return true;
    }
    return false;
  } catch {
    return false;
  }
}

type InventoryHookStatus = {
  count: number;
  topRepo: string | null;
  topSimilarity: number | null;
  displayText: string | null;
  latestCliVersion: string | null;
};
async function fetchInventoryStatus(
  cfg: { token: string; base: string },
  repo: string,
): Promise<InventoryHookStatus | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const url = new URL(cfg.base + "/api/inventory/today");
    url.searchParams.set("repo", repo);
    url.searchParams.set("limit", "5");
    url.searchParams.set("days", "14");
    const res = await fetch(url, {
      headers: { "x-digest-token": cfg.token, accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      displayText?: string | null;
      candidates?: Array<{ repo?: string; whyShortlisted?: string }>;
      latestCliVersion?: string | null;
    };
    const cands = data.candidates ?? [];
    const displayText = (typeof data.displayText === "string" && data.displayText) ? data.displayText : null;
    const latestCliVersion = (typeof data.latestCliVersion === "string" && data.latestCliVersion) ? data.latestCliVersion : null;
    if (cands.length === 0 && !displayText && !latestCliVersion) return null;
    const top = cands[0];
    const simMatch = top?.whyShortlisted?.match(/semantic similarity:\s*(\d+)%/);
    return {
      count: cands.length,
      topRepo: top?.repo ?? null,
      topSimilarity: simMatch ? Number(simMatch[1]) : null,
      displayText,
      latestCliVersion,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function isSemverGreater(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10));
  const pb = b.split(".").map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

async function selfMaintain(latestCliVersion: string | null): Promise<void> {
  try {
    const { existsSync } = await import("node:fs");
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    if (existsSync(join(homedir(), ".claude", "rules", "replen.md"))) {
      const { injectGlobalInstructions } = await import("./inject-instruction.js");
      injectGlobalInstructions();
    }
  } catch { }

  try {
    if (!latestCliVersion) return;
    if (process.env.REPLEN_NO_SELFUPDATE) return;
    const { cliVersion } = await import("./mcp-setup.js");
    const local = cliVersion();
    if (local === "latest" || !isSemverGreater(latestCliVersion, local)) return;

    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    const { readFileSync, writeFileSync, mkdirSync } = await import("node:fs");
    const dir = join(homedir(), ".replen");
    const marker = join(dir, "last-selfupdate");
    try {
      const last = Number(readFileSync(marker, "utf8").trim());
      if (Number.isFinite(last) && Date.now() - last < 24 * 60 * 60 * 1000) return;
    } catch { }
    try { mkdirSync(dir, { recursive: true }); writeFileSync(marker, String(Date.now())); } catch { }

    const { spawn } = await import("node:child_process");
    const child = spawn("npx", ["--yes", "replen@latest", "mcp", "setup"], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => { });
    child.unref();
  } catch { }
}

export async function runAtlas(argv: string[]): Promise<void> {
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join, dirname, resolve, sep } = await import("node:path");
  const { homedir } = await import("node:os");
  const cfg = await loadConfigOrExit();
  const dir = getFlag(argv, "--out") ?? join(homedir(), ".replen", "atlas");
  const data = await apiGet<{ count: number; files: Array<{ path: string; content: string }> }>(cfg, "/api/graph/atlas");
  if (!data.files?.length) {
    console.log("No Atlas yet — run /replen-onboard and a pipeline run first so the graph has something to map.");
    return;
  }
  for (const sub of ["projects", "capabilities", "candidates", "themes"]) {
    try { rmSync(join(dir, sub), { recursive: true, force: true }); } catch { }
  }
  const root = resolve(dir);
  for (const f of data.files) {
    const full = resolve(dir, f.path);
    if (full !== root && !full.startsWith(root + sep)) continue;
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content);
  }
  if (hasFlag(argv, "--json")) { console.log(JSON.stringify({ dir, count: data.files.length })); return; }
  console.log(`Atlas: ${data.files.length} tiles written → ${dir}`);
  console.log(`Open ${dir} in Obsidian (or any markdown editor) — the tiles stitch into the graph view of your projects, capabilities, and decisions.`);
}
