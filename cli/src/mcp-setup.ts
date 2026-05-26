import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { installSkills } from "./skill-install.js";

const SERVER_NAME = "replen";

const CLAUDE_CONFIG = join(homedir(), ".claude.json");
const CODEX_CONFIG = join(homedir(), ".codex", "config.toml");
const GEMINI_CONFIG = join(homedir(), ".gemini", "settings.json");

export async function setupMcp(token: string, base: string): Promise<void> {
  console.log(`  Wiring replen MCP into agent configs…`);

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
  const outcome = await injectInstructions();
  const summary = summariseOutcome(outcome);
  if (summary) console.log(summary);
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
      args: ["-y", "@replen/mcp"],
      env: { DIGEST_BASE_URL: base, DIGEST_TOKEN: token },
    };

    const hooks = installSessionStartHook(
      (config.hooks as Record<string, unknown> | undefined) ?? {},
    );

    writeJsonAtomic(path, { ...config, mcpServers, hooks });
    return { ok: true, label: "Claude Code", path, action: existed ? "updated" : "added" };
  } catch (e) {
    return { ok: false, label: "Claude Code", path, error: (e as Error).message };
  }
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
      args: ["-y", "@replen/mcp"],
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
    const config = readToml(path);
    const mcpServers = (config.mcp_servers as Record<string, unknown> | undefined) ?? {};
    const existed = !!mcpServers[SERVER_NAME];

    mcpServers[SERVER_NAME] = {
      command: "npx",
      args: ["-y", "@replen/mcp"],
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
  writeFileSync(backup, readFileSync(path));
}

const HOOK_COMMAND = "npx --quiet replen check-new --hook";
const HOOK_MARKER = "replen check-new --hook";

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
