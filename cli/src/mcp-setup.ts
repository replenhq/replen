import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { installSkills } from "./skill-install.js";

const SERVER_NAME = "replen";
const CONFIG_PATH = join(homedir(), ".claude.json");

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { }
}

export async function setupMcp(token: string, base: string): Promise<void> {
  console.log(`  Wiring replen MCP into Claude Code config…`);

  if (existsSync(CONFIG_PATH)) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${CONFIG_PATH}.bak.${ts}`;
    writeFileSync(backup, readFileSync(CONFIG_PATH));
    console.log(`  (backed up existing config to ${backup})`);
  }

  let config: Record<string, unknown>;
  try {
    config = readJson(CONFIG_PATH);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ✗ ${CONFIG_PATH} is not valid JSON: ${msg}`);
    console.error(`    Fix the file manually and run \`replen mcp setup\`.`);
    process.exit(1);
  }

  const mcpServers = (config.mcpServers as Record<string, unknown> | undefined) ?? {};
  const overwrite = !!mcpServers[SERVER_NAME];

  mcpServers[SERVER_NAME] = {
    type: "stdio",
    command: "npx",
    args: ["-y", "@replen/mcp"],
    env: {
      DIGEST_BASE_URL: base,
      DIGEST_TOKEN: token,
    },
  };

  const hooks = installSessionStartHook(
    (config.hooks as Record<string, unknown> | undefined) ?? {},
  );

  writeJsonAtomic(CONFIG_PATH, { ...config, mcpServers, hooks });

  console.log(`  ✓ ${overwrite ? "Updated" : "Added"} "${SERVER_NAME}" in ${CONFIG_PATH}`);
  console.log(`  ✓ Installed SessionStart hook (surfaces new matches automatically)`);

  installSkills();

  console.log("");
  const { injectInstructions, summariseOutcome } = await import("./inject-instruction.js");
  const outcome = await injectInstructions();
  const summary = summariseOutcome(outcome);
  if (summary) console.log(summary);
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
