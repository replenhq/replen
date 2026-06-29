import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readConfig, writeConfig, type Config } from "./config.js";

export type ParsedVaults = { global: string[]; byRepo: Record<string, string> };

function expandTilde(p: string): string {
  if (p === "~" || p.startsWith("~/")) return p === "~" ? homedir() : join(homedir(), p.slice(2));
  return resolve(p);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRepoKey(s: string): boolean {
  return /^[^\s/]+\/[^\s/]+$/.test(s);
}

export function collectVaultFlags(argv: string[]): ParsedVaults {
  const raw: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--vault" && argv[i + 1]) raw.push(argv[++i]);
    else if (a.startsWith("--vault=")) raw.push(a.slice("--vault=".length));
  }

  const out: ParsedVaults = { global: [], byRepo: {} };
  for (const val of raw) {
    const eq = val.indexOf("=");
    if (eq > 0 && isRepoKey(val.slice(0, eq))) {
      const repo = val.slice(0, eq);
      const path = expandTilde(val.slice(eq + 1));
      if (!isDir(path)) {
        console.warn(`  · --vault ${repo}: not a directory, skipping: ${path}`);
        continue;
      }
      out.byRepo[repo] = path;
    } else {
      const path = expandTilde(val);
      if (!isDir(path)) {
        console.warn(`  · --vault: not a directory, skipping: ${path}`);
        continue;
      }
      out.global.push(path);
    }
  }
  return out;
}

export function hasVaultFlags(parsed: ParsedVaults): boolean {
  return parsed.global.length > 0 || Object.keys(parsed.byRepo).length > 0;
}

export async function persistVaults(parsed: ParsedVaults): Promise<Config["vaults"] | null> {
  if (!hasVaultFlags(parsed)) return null;
  const cfg = await readConfig();
  if (!cfg) return null;
  const existing = cfg.vaults ?? {};
  const global = Array.from(new Set([...(existing.global ?? []), ...parsed.global]));
  const byRepo = { ...(existing.byRepo ?? {}), ...parsed.byRepo };
  const vaults = { global, byRepo };
  await writeConfig({ ...cfg, vaults });
  return vaults;
}

export function summariseVaults(vaults: NonNullable<Config["vaults"]>): string {
  const lines: string[] = [];
  for (const g of vaults.global ?? []) lines.push(`  ✓ vault (all repos): ${g}`);
  for (const [repo, p] of Object.entries(vaults.byRepo ?? {})) lines.push(`  ✓ vault for ${repo}: ${p}`);
  return lines.join("\n");
}
