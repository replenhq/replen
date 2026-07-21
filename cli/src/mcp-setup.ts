import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { installSkills } from "./skill-install.js";

const SERVER_NAME = "replen";

let MCP_PKG = "@replen/mcp@^1";

async function resolveMcpPkg(): Promise<string> {
  try {
    const res = await fetch("https://registry.npmjs.org/@replen/mcp/latest", { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const j = (await res.json()) as { version?: string };
      if (typeof j.version === "string" && j.version) return `@replen/mcp@${j.version}`;
    }
  } catch { }
  return "@replen/mcp@^1";
}

const CLAUDE_CONFIG = join(homedir(), ".claude.json");
const CLAUDE_SETTINGS = join(homedir(), ".claude", "settings.json");
const CODEX_CONFIG = join(homedir(), ".codex", "config.toml");
const GEMINI_CONFIG = join(homedir(), ".gemini", "settings.json");

const REPLEN_AUTO_ALLOW = [
  "mcp__replen__replen_match",
  "mcp__replen__replen_record_triage",
  "mcp__replen__replen_state",
  "mcp__replen__replen_capture_insight",
  "mcp__replen__replen_recall",
  "mcp__replen__replen_leaps",
  "mcp__replen__replen_queue",
  "mcp__replen__replen_onboard_state",
  "mcp__replen__replen_set_tags",
  "mcp__replen__replen_set_capabilities",
  "mcp__replen__replen_set_versions",
  "mcp__replen__replen_set_product",
  "mcp__replen__replen_help",
];

export async function setupMcp(
  token: string,
  base: string,
  opts: { onlyRepos?: string[] } = {},
): Promise<void> {
  console.log(`  Wiring replen MCP into agent configs…`);

  MCP_PKG = await resolveMcpPkg();
  console.log(`  MCP version pinned to ${MCP_PKG}`);

  const results: HostSetupResult[] = [];
  results.push(setupClaude(token, base));
  results.push(setupCodex(token, base));
  results.push(setupGemini(token, base));

  for (const r of results) {
    if (r.ok) {
      console.log(`  ✓ ${r.label}: ${r.action} (${r.path})`);
    } else {
      console.warn(`  ⚠ ${r.label}: skipped — ${r.error}`);
    }
  }

  installSkills();

  console.log("");
  const { injectInstructions, summariseOutcome } = await import("./inject-instruction.js");
  const outcome = await injectInstructions({ onlyRepos: opts.onlyRepos });
  const summary = summariseOutcome(outcome);
  if (summary) console.log(summary);

  console.log("");
  console.log("  ▸ Next: open Claude Code and run  /replen-onboard");
  console.log("    It sets Replen up across your active repos in the background —");
  console.log("    reading each one and building a tailored profile so matches are");
  console.log("    relevant, not generic. Runs autonomously; nothing to wait on.");
}

type HostSetupResult =
  | { ok: true; label: string; path: string; action: "added" | "updated" }
  | { ok: false; label: string; path: string; error: string };

function setupClaude(token: string, base: string): HostSetupResult {
  const path = CLAUDE_CONFIG;
  try {
    backupIfExists(path);
    const config = readJson(path);
    const mcpServers = (config.mcpServers as Record<string, unknown> | undefined) ?? {};
    const existed = !!mcpServers[SERVER_NAME];

    mcpServers[SERVER_NAME] = {
      type: "stdio",
      command: "npx",
      args: ["-y", MCP_PKG],
      env: { DIGEST_BASE_URL: base, DIGEST_TOKEN: token },
    };

    const hooks = installSessionStartHook(
      (config.hooks as Record<string, unknown> | undefined) ?? {},
    );

    writeJsonAtomic(path, { ...config, mcpServers, hooks });

    try {
      allowlistClaudeTools();
    } catch (e) {
      console.warn(`  ⚠ Claude Code allowlist skipped — ${(e as Error).message}`);
    }

    return { ok: true, label: "Claude Code", path, action: existed ? "updated" : "added" };
  } catch (e) {
    return { ok: false, label: "Claude Code", path, error: (e as Error).message };
  }
}

function allowlistClaudeTools(): void {
  const path = CLAUDE_SETTINGS;
  mkdirSync(dirname(path), { recursive: true });
  const config = existsSync(path) ? readJson(path) : {};
  const permissions = (config.permissions as Record<string, unknown> | undefined) ?? {};
  const existingAllow = Array.isArray(permissions.allow) ? (permissions.allow as string[]) : [];
  const allow = Array.from(new Set([...existingAllow, ...REPLEN_AUTO_ALLOW]));
  if (allow.length === existingAllow.length) return;
  backupIfExists(path);
  writeJsonAtomic(path, { ...config, permissions: { ...permissions, allow } });
  console.log(`  ✓ Claude Code: allowlisted replen read tools (no more per-session prompts)`);
}

function setupGemini(token: string, base: string): HostSetupResult {
  const path = GEMINI_CONFIG;
  try {
    backupIfExists(path);
    const config = readJson(path);
    const mcpServers = (config.mcpServers as Record<string, unknown> | undefined) ?? {};
    const existed = !!mcpServers[SERVER_NAME];

    mcpServers[SERVER_NAME] = {
      command: "npx",
      args: ["-y", MCP_PKG],
      env: { DIGEST_BASE_URL: base, DIGEST_TOKEN: token },
    };

    writeJsonAtomic(path, { ...config, mcpServers });
    return { ok: true, label: "Gemini CLI", path, action: existed ? "updated" : "added" };
  } catch (e) {
    return { ok: false, label: "Gemini CLI", path, error: (e as Error).message };
  }
}

function setupCodex(token: string, base: string): HostSetupResult {
  const path = CODEX_CONFIG;
  try {
    backupIfExists(path);
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8");
      if (/^\s*#/m.test(raw)) {
        console.warn(`  ⚠ ${path}: comments/formatting in this TOML aren't preserved when Replen edits it (a .bak was saved next to it).`);
      }
    }
    const config = readToml(path);
    const mcpServers = (config.mcp_servers as Record<string, unknown> | undefined) ?? {};
    const existed = !!mcpServers[SERVER_NAME];

    mcpServers[SERVER_NAME] = {
      command: "npx",
      args: ["-y", MCP_PKG],
      env: { DIGEST_BASE_URL: base, DIGEST_TOKEN: token },
    };

    writeTomlAtomic(path, { ...config, mcp_servers: mcpServers });
    return { ok: true, label: "Codex", path, action: existed ? "updated" : "added" };
  } catch (e) {
    return { ok: false, label: "Codex", path, error: (e as Error).message };
  }
}

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function readToml(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  if (!raw.trim()) return {};
  return parseToml(raw) as Record<string, unknown>;
}

function writeJsonAtomic(path: string, data: unknown): void {
  writeAtomic(path, JSON.stringify(data, null, 2) + "\n");
}

function writeTomlAtomic(path: string, data: Record<string, unknown>): void {
  writeAtomic(path, stringifyToml(data) + "\n");
}

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${Date.now()}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
  }
}

function backupIfExists(path: string): void {
  if (!existsSync(path)) return;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${path}.bak.${ts}`;
  writeFileSync(backup, readFileSync(path), { mode: 0o600 });
}

const HOOK_COMMAND = `npx --quiet replen@${cliVersion()} check-new --hook`;
const HOOK_MARKER = "check-new --hook";

export function cliVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "latest";
  } catch {
    return "latest";
  }
}

type HookEntry = {
  matcher?: string;
  hooks?: Array<{ type: string; command?: string }>;
};

function installSessionStartHook(
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const sessionStart = ((existing.SessionStart as HookEntry[] | undefined) ?? []).slice();

  const ours: HookEntry = {
    matcher: "*",
    hooks: [{ type: "command", command: HOOK_COMMAND }],
  };

  const idx = sessionStart.findIndex((entry) =>
    (entry.hooks ?? []).some((h) => typeof h.command === "string" && h.command.includes(HOOK_MARKER)),
  );

  if (idx >= 0) {
    sessionStart[idx] = ours;
  } else {
    sessionStart.push(ours);
  }

  return { ...existing, SessionStart: sessionStart };
}
