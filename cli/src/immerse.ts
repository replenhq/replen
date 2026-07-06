import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { loadConfigOrExit, apiGet, apiPost } from "./api.js";
import { resolveAndWalk } from "./sync-projects.js";
import type { Config } from "./config.js";

const MAX_FILE_BYTES = 1_000_000;

const SENSITIVE_DIRS = new Set([".git", ".aws", ".ssh", ".gnupg", ".docker"]);
const SENSITIVE_NAMES = new Set([
  ".npmrc", ".netrc", ".envrc", ".pgpass", ".dockercfg",
  "credentials", "serviceaccount.json", "service-account.json",
  "terraform.tfstate", "terraform.tfstate.backup",
]);
const SENSITIVE_EXTS = [
  ".pem", ".key", ".p12", ".pfx", ".pgp", ".gpg", ".asc",
  ".jks", ".keystore", ".ppk", ".tfstate",
];
const SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java",
  ".rb", ".php", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".swift", ".kt",
  ".scala", ".sh", ".css", ".scss", ".sass", ".html", ".vue", ".svelte", ".sql",
]);
const SECRET_WORDS = new Set([
  "secret", "secrets", "credential", "credentials", "token", "tokens",
  "password", "passwords", "passwd",
]);
function isSensitivePath(rel: string): boolean {
  const segs = rel.split(/[\\/]/).map((s) => s.toLowerCase().replace(/\.+$/, ""));
  if (segs.some((s) => SENSITIVE_DIRS.has(s))) return true;
  const base = segs[segs.length - 1] ?? "";
  if (SENSITIVE_NAMES.has(base)) return true;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (SENSITIVE_EXTS.some((ext) => base.endsWith(ext))) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot) : "";
  if (ext === "" && (base === "deploy_key" || base.endsWith("_key"))) return true;
  if (!SOURCE_EXTS.has(ext)) {
    const words = base.split(/[^a-z0-9]+/).filter(Boolean);
    if (words.some((w) => SECRET_WORDS.has(w))) return true;
  }
  return false;
}

type Manifest = { tier: string; paths: string[]; storedCodeHash: string | null };
type IngestResult = { ok: boolean; unchanged: boolean; filesEmbedded?: number; chunksEmbedded?: number; skipped?: string };

export async function runImmerse(argv: string[]): Promise<void> {
  const sub = (argv[0] ?? "").toLowerCase();
  const cfg = await loadConfigOrExit();

  if (sub === "status") {
    const { tier } = await apiGet<{ tier: string }>(cfg, "/api/settings/immersion");
    console.log(`Immersion (account default): ${tier}`);
    if (tier === "off") console.log("Run `npx replen immerse on` to enable it. Your code is embedded, then discarded — only vectors are kept.");
    return;
  }

  if (sub === "off") {
    await apiPost(cfg, "/api/settings/immersion", { tier: "off" });
    console.log("Immersion turned OFF for your account. Existing code vectors are dropped on the next run.");
    return;
  }

  if (sub === "on") {
    await apiPost(cfg, "/api/settings/immersion", { tier: "embeddings" });
    console.log("Immersion ON (vectors-only). Your code is embedded server-side and the source discarded — only the vectors persist.\n");
    await send(cfg);
    return;
  }

  const { tier } = await apiGet<{ tier: string }>(cfg, "/api/settings/immersion");
  if (tier === "off") {
    console.log("Immersion is off for your account. Run `npx replen immerse on` to enable it (vectors-only — your code is embedded, then discarded).");
    return;
  }
  await send(cfg);
}

async function send(cfg: Config): Promise<void> {
  console.log("Scanning local repos…");
  const { result } = await resolveAndWalk([]);
  const repos = result.projects.filter((p) => p.githubFullName && p.localPath);
  if (repos.length === 0) {
    console.log("  · No local git repos with GitHub remotes found. Nothing to send.");
    return;
  }

  let grounded = 0, totalFiles = 0, totalChunks = 0, unchanged = 0;
  let reachable = 0;
  let withPaths = 0;
  for (const repo of repos) {
    let manifest: Manifest;
    try {
      manifest = await apiPost<Manifest>(cfg, "/api/immersion/manifest", { githubFullName: repo.githubFullName });
    } catch {
      continue;
    }
    reachable++;
    if (manifest.tier === "off" || !Array.isArray(manifest.paths) || manifest.paths.length === 0) continue;
    withPaths++;

    const root = resolve(repo.localPath);
    const files: Array<{ rel: string; content: string }> = [];
    for (const rel of manifest.paths) {
      try {
        if (typeof rel !== "string" || rel.split(/[\\/]/).includes("..")) continue;
        if (isSensitivePath(rel)) continue;
        const abs = resolve(root, rel);
        if (abs !== root && !abs.startsWith(root + sep)) continue;
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        const content = readFileSync(abs, "utf8");
        if (content.trim()) files.push({ rel, content });
      } catch {
      }
    }
    if (files.length === 0) continue;

    let res: IngestResult;
    try {
      res = await apiPost<IngestResult>(cfg, "/api/immersion/ingest", { githubFullName: repo.githubFullName, files });
    } catch (e) {
      console.warn(`  ✗ ${repo.githubFullName}: ${(e as Error).message}`);
      continue;
    }
    if (res.unchanged) { unchanged++; continue; }
    grounded++;
    totalFiles += res.filesEmbedded ?? 0;
    totalChunks += res.chunksEmbedded ?? 0;
    console.log(`  ✓ ${repo.githubFullName}: ${res.chunksEmbedded ?? 0} chunk(s) from ${res.filesEmbedded ?? 0} file(s)`);
  }

  if (grounded > 0 || unchanged > 0) {
    const parts: string[] = [];
    if (grounded > 0) parts.push(`grounded ${grounded} repo(s) — ${totalChunks} chunk(s) from ${totalFiles} file(s)`);
    if (unchanged > 0) parts.push(`${unchanged} unchanged`);
    console.log(`\nImmersion: ${parts.join(", ")}.`);
    return;
  }

  if (reachable === 0) {
    console.log("\nImmersion: none of your local repos are registered with Replen yet — nothing to ground.");
    console.log("Register them with `npx replen` (or `npx replen sync-projects`), then run `/replen-onboard` in Claude Code to ground them. After that, `npx replen immerse` will have something to send.");
  } else if (withPaths === 0) {
    console.log("\nImmersion is on, but none of your repos are onboarded yet, so there's nothing to send.");
    console.log("Run `/replen-onboard` in Claude Code first (it's also offered automatically at the start of a session) — it reads each repo and records which files implement each capability. Then re-run `npx replen immerse`.");
  } else {
    console.log("\nImmersion: nothing to update (no readable grounded files changed).");
  }
}
