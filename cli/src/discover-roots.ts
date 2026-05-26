import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { readConfig } from "./config.js";

export type RootSource =
  | "flag"
  | "env"
  | "config"
  | "cwd"
  | "claude-json"
  | "hardcoded"
  | "prompt";

export type DiscoveredRoots = {
  roots: string[];
  source: RootSource;
};

export function rootsFromFlag(flagValues: string[]): string[] {
  return flagValues.map(expandTilde).filter(existsAndIsDir);
}

export function rootsFromEnv(): string[] {
  const env = process.env.REPLEN_PROJECT_ROOTS;
  if (!env) return [];
  return env.split(":").map((s) => s.trim()).filter(Boolean).map(expandTilde).filter(existsAndIsDir);
}

export async function rootsFromConfig(): Promise<string[]> {
  const cfg = await readConfig();
  if (!cfg?.projectRoots?.length) return [];
  return cfg.projectRoots.map(expandTilde).filter(existsAndIsDir);
}

export function rootsFromCwdWalkUp(): string[] {
  const cwd = process.cwd();
  const home = homedir();
  let dir = cwd;
  while (dir !== "/" && dir !== home && dir.length > 1) {
    if (existsSync(join(dir, ".git"))) {
      const parent = dirname(dir);
      if (parent.startsWith(home) && parent !== home) return [parent];
      return [];
    }
    dir = dirname(dir);
  }
  return [];
}

export function rootsFromClaudeJson(): string[] {
  const claudePath = join(homedir(), ".claude.json");
  if (!existsSync(claudePath)) return [];
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(claudePath, "utf8"));
  } catch {
    return [];
  }
  if (!data || typeof data !== "object") return [];
  const projects = (data as { projects?: Record<string, unknown> }).projects;
  if (!projects || typeof projects !== "object") return [];

  const parentCounts = new Map<string, number>();
  for (const path of Object.keys(projects)) {
    if (!path.startsWith("/")) continue;
    const parent = dirname(path);
    if (!parent.startsWith(homedir())) continue;
    parentCounts.set(parent, (parentCounts.get(parent) ?? 0) + 1);
  }
  return Array.from(parentCounts.entries())
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([parent]) => parent)
    .filter(existsAndIsDir);
}

export function rootsFromHardcoded(): string[] {
  return ["github", "code", "projects", "Code", "Projects", "dev", "src", "work"]
    .map((n) => join(homedir(), n))
    .filter(existsAndIsDir);
}

export async function promptForRoot(): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const home = homedir();
  const suggestion = pickPromptSuggestion() ?? home;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`\n  Where do you keep your code? [${suggestion}]: `)).trim();
    const chosen = answer || suggestion;
    const expanded = expandTilde(chosen);
    if (!existsAndIsDir(expanded)) {
      console.warn(`  ✗ Not a directory: ${expanded}`);
      return null;
    }
    return expanded;
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

function pickPromptSuggestion(): string | null {
  const fromCwd = rootsFromCwdWalkUp();
  if (fromCwd[0]) return fromCwd[0];
  const fromClaude = rootsFromClaudeJson();
  if (fromClaude[0]) return fromClaude[0];
  const fromHard = rootsFromHardcoded();
  if (fromHard[0]) return fromHard[0];
  return null;
}

function expandTilde(p: string): string {
  if (p === "~" || p.startsWith("~/")) {
    return p === "~" ? homedir() : join(homedir(), p.slice(2));
  }
  return resolve(p);
}

function existsAndIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
