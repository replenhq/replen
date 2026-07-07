#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./server.js";
import { runSetup } from "./setup.js";
import { detectCurrentRepo } from "./repo-detect.js";
import { refreshAtlasVaultInBackground } from "./atlas-sync.js";
import { autoRegisterCwdRepoInBackground } from "./auto-register.js";

async function main() {
  if (process.argv[2] === "setup") {
    await runSetup(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "--version" || process.argv[2] === "-v") {
    const pkg = JSON.parse(
      (await import("fs")).readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    console.log(pkg.version);
    return;
  }
  if (process.argv[2] === "--help" || process.argv[2] === "-h") {
    console.error(`replen-mcp: MCP server for replen (https://replen.dev)

Commands:
  replen-mcp setup --token=<DIGEST_TOKEN> [--base=<URL>]
      Install this server's entry into ~/.claude.json. Restart Claude Code after.

  replen-mcp
      Run as MCP stdio server. Reads DIGEST_TOKEN and DIGEST_BASE_URL from env.
      Spawned by your MCP host (Claude Code / Codex); you shouldn't run this directly.
`);
    return;
  }
  const baseUrl = (process.env.DIGEST_BASE_URL ?? "http://localhost:3030").replace(/\/+$/, "");
  const token = process.env.DIGEST_TOKEN;
  if (!token) {
    const pkg = JSON.parse(
      (await import("fs")).readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    const interactive = process.stdout.isTTY || process.stderr.isTTY;
    if (interactive) {
      console.log(
        `✓ @replen/mcp ${pkg.version} is installed and cached.\n\n` +
        `Nothing to do here — this server runs *inside* Claude Code / Codex, which\n` +
        `connects to it automatically. You ran it directly (e.g. to pull the latest\n` +
        `version), and that worked.\n\n` +
        `Next: restart your AI session to pick up this version.\n` +
        `First-time setup instead? Run \`npx replen\`.`,
      );
      process.exit(0);
    }
    console.error("DIGEST_TOKEN not provided by the MCP host. Re-run `npx replen` to (re)write the server config, then restart your session. Token setup: app.replen.dev/settings.");
    process.exit(1);
  }

  const server = new Server(
    { name: "replen", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  const detected = detectCurrentRepo();
  const defaultRepo = detected?.ownerRepo ?? null;
  const repoToplevel = detected?.toplevel ?? null;
  const cfg = { baseUrl, token, defaultRepo, repoToplevel };

  registerTools(server, cfg);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[replen-mcp] connected · base=${baseUrl}` +
    (defaultRepo ? ` · scope=${defaultRepo}` : ` · scope=(no git repo detected)`),
  );

  refreshAtlasVaultInBackground(cfg);

  autoRegisterCwdRepoInBackground(cfg);
}

main().catch((e) => {
  console.error("[replen-mcp] fatal:", e);
  process.exit(1);
});
