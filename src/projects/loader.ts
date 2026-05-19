import { createHash } from "node:crypto";
import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";
import { fetchRepoHead, fetchFile, fetchTree, GitHubApiError, type TreeEntry } from "../github/repo-content";

export type DiscoverOpts = {
  extraDocPaths?: string[];
  extraDocsBudget?: number;
  extraDocCharLimit?: number;
};

export type LocalProject = {
  slug: string;
  path: string;
  name: string;
  readmeMd: string | null;
  claudeMd: string | null;
  techSummary: string | null;
  profileHash: string;
  active: boolean;
  included?: boolean;
  sensitivity?: "low" | "high";
  llmProvider?: "auto" | "deepseek" | "anthropic";
  activitySummary?: import("./activity-summary").ProjectActivitySummary | null;
};

const DOC_NAMES = [
  "README.md", "Readme.md", "readme.md", "README.MD",
  "SPEC.md", "Spec.md", "spec.md",
  "DESIGN.md", "design.md",
  "ARCHITECTURE.md", "Architecture.md", "architecture.md",
  "CHANGELOG.md", "Changelog.md", "changelog.md",
  "PRODUCT_PLAN.md", "PLAN.md", "plan.md",
  "roadmap.md", "ROADMAP.md", "Roadmap.md",
  "ACTION-PLAN.md", "ACTION_PLAN.md", "action-plan.md",
  "AUDIT.md", "AUDIT-REPORT.md", "FULL-AUDIT-REPORT.md",
  "NOTES.md", "OVERVIEW.md",
];
const CLAUDE_NAMES = [
  "CLAUDE.md", "Claude.md", "claude.md",
  "AGENTS.md", "agents.md",
  "HANDOVER.md", "Handover.md", "handover.md",
  "HANDOFF.md", "Handoff.md", "handoff.md",
  "GEMINI.md", "Gemini.md", "gemini.md",
  "COPILOT.md", "Copilot.md", "copilot.md",
  ".cursorrules",
  ".windsurfrules",
];
const MANIFEST_NAMES = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Gemfile", "requirements.txt"];

const DOC_DENY_LIST = new Set([
  "CONTRIBUTING.md", "Contributing.md", "contributing.md",
  "CODE_OF_CONDUCT.md", "Code_of_conduct.md", "code_of_conduct.md",
  "LICENSE", "License", "license",
  "LICENSE.md", "License.md", "license.md",
  "LICENSE.txt", "License.txt", "license.txt",
  "COPYING", "COPYING.md",
  "NOTICE", "Notice", "notice",
  "NOTICE.md", "Notice.md", "notice.md",
  "SECURITY.md", "Security.md", "security.md",
  "SUPPORT.md", "Support.md", "support.md",
  "AUTHORS", "AUTHORS.md",
  "FUNDING.yml",
]);

const DEFAULT_AUX_PATTERNS = [
  "docs/**/*.md",
  ".cursor/rules/**/*.md",
  "*-SETUP.md",
  ".specify/specs/**/*.md",
  ".specify/memory/*.md",
];

export type DiscoverResult = {
  projects: LocalProject[];
  skippedNoRepo: string[];
};

export async function discoverProjectsForUser(
  userId: number,
  token: string,
  opts: DiscoverOpts = {},
): Promise<DiscoverResult> {
  const rows = await db
    .select()
    .from(schema.projectProfiles)
    .where(eq(schema.projectProfiles.userId, userId));

  const userPatterns = (opts.extraDocPaths ?? []).map((s) => s.trim()).filter(Boolean);
  const allPatterns = [...DEFAULT_AUX_PATTERNS, ...userPatterns];
  const perPatternCap = opts.extraDocsBudget ?? 8;
  const charLimit = opts.extraDocCharLimit ?? 20_000;

  const out: LocalProject[] = [];
  const skippedNoRepo: string[] = [];
  for (const row of rows) {
    if (!row.githubFullName || !/^[\w.-]+\/[\w.-]+$/.test(row.githubFullName)) {
      if (row.active && row.included) skippedNoRepo.push(row.slug);
      continue;
    }
    const [owner, repoName] = row.githubFullName.split("/");

    let head;
    try {
      head = await fetchRepoHead(owner, repoName, token);
    } catch (e) {
      if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
      console.warn(`[loader] head ${row.githubFullName} failed:`, (e as Error).message);
      continue;
    }
    if (!head) continue;

    let tree;
    try {
      tree = await fetchTree(owner, repoName, head.headSha, token);
    } catch (e) {
      if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
      console.warn(`[loader] tree ${row.githubFullName} failed:`, (e as Error).message);
      continue;
    }
    if (!tree) continue;
    const blobs = tree.entries.filter((t) => t.type === "blob");
    const blobPaths = new Set(blobs.map((b) => b.path));

    const docMd = await fetchAllByName(owner, repoName, head.headSha, blobPaths, DOC_NAMES, token);
    const claudeMdRaw = await fetchAllByName(owner, repoName, head.headSha, blobPaths, CLAUDE_NAMES, token);
    const extraDocs = allPatterns.length > 0
      ? await fetchExtraDocsByGlob(owner, repoName, head.headSha, blobs, allPatterns, perPatternCap, charLimit, token)
      : [];
    const claudeMd = mergeExtraIntoClaudeMd(claudeMdRaw, extraDocs);
    const techSummary = await buildTechSummaryFromTree(owner, repoName, head.headSha, blobs, blobPaths, token);

    const hasManifest = MANIFEST_NAMES.some((n) => blobPaths.has(n));
    if (!docMd && !claudeMd && !hasManifest) continue;

    const profile = `${docMd ?? ""}\n---\n${claudeMd ?? ""}\n---\n${techSummary ?? ""}`;
    const profileHash = createHash("sha1").update(profile).digest("hex");
    out.push({
      slug: row.slug,
      path: `github:${row.githubFullName}`,
      name: row.name,
      readmeMd: docMd,
      claudeMd,
      techSummary,
      profileHash,
      active: docMd !== null || claudeMd !== null || techSummary !== null,
    });
  }
  return { projects: out, skippedNoRepo };
}

async function fetchAllByName(
  owner: string,
  repoName: string,
  ref: string,
  blobPaths: Set<string>,
  names: string[],
  token: string,
): Promise<string | null> {
  const parts: string[] = [];
  for (const n of names) {
    if (DOC_DENY_LIST.has(n)) continue;
    if (!blobPaths.has(n)) continue;
    try {
      const content = await fetchFile(owner, repoName, n, token, ref);
      if (!content) continue;
      parts.push(`# === file: ${n} ===\n${content.slice(0, 20_000)}`);
    } catch (e) {
      if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

async function fetchExtraDocsByGlob(
  owner: string,
  repoName: string,
  ref: string,
  blobs: TreeEntry[],
  patterns: string[],
  perPatternCap: number,
  charLimit: number,
  token: string,
): Promise<Array<{ path: string; content: string }>> {
  const collected: Array<{ path: string; content: string }> = [];
  const regexes = patterns.map(globToRegex);
  const counts = new Array(patterns.length).fill(0);
  const seen = new Set<string>();
  for (const b of blobs) {
    if (b.path.startsWith("node_modules/") || b.path.includes("/node_modules/")) continue;
    if (b.path.startsWith(".") && !b.path.startsWith(".cursor/") && !b.path.startsWith(".specify/")) continue;
    const base = b.path.includes("/") ? b.path.slice(b.path.lastIndexOf("/") + 1) : b.path;
    if (DOC_DENY_LIST.has(base)) continue;
    for (let i = 0; i < regexes.length; i++) {
      if (counts[i] >= perPatternCap) continue;
      if (regexes[i].test(b.path) && !seen.has(b.path)) {
        seen.add(b.path);
        try {
          const content = await fetchFile(owner, repoName, b.path, token, ref);
          if (content) {
            collected.push({ path: b.path, content: content.slice(0, charLimit) });
            counts[i]++;
          }
        } catch (e) {
          if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
        }
        break;
      }
    }
  }
  return collected;
}

async function buildTechSummaryFromTree(
  owner: string,
  repoName: string,
  ref: string,
  blobs: TreeEntry[],
  blobPaths: Set<string>,
  token: string,
): Promise<string> {
  const parts: string[] = [];
  if (blobPaths.has("package.json")) {
    try {
      const raw = await fetchFile(owner, repoName, "package.json", token, ref);
      if (raw) {
        const pkg = JSON.parse(raw) as { name?: string; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        parts.push(`node project: ${pkg.name ?? "?"}; deps: ${Object.keys(deps).slice(0, 30).join(", ")}`);
      }
    } catch (e) {
      if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
    }
  }
  if (blobPaths.has("pyproject.toml")) parts.push("python project (pyproject.toml present)");
  if (blobPaths.has("Cargo.toml")) parts.push("rust project (Cargo.toml present)");
  if (blobPaths.has("go.mod")) parts.push("go project (go.mod present)");
  const topDirs = new Set<string>();
  for (const b of blobs) {
    const slash = b.path.indexOf("/");
    if (slash > 0) topDirs.add(b.path.slice(0, slash));
  }
  const interesting = ["src", "app", "lib", "server", "client", "api"].filter((d) => topDirs.has(d));
  if (interesting.length) parts.push(`top-level: ${interesting.join(", ")}`);
  return parts.join("\n");
}

function mergeExtraIntoClaudeMd(claudeMd: string | null, extras: Array<{ path: string; content: string }>): string | null {
  if (extras.length === 0) return claudeMd;
  const block = extras
    .map((d) => `\n\n# === extra-doc: ${d.path} ===\n${d.content}`)
    .join("");
  return (claudeMd ?? "") + block;
}

function globToRegex(glob: string): RegExp {
  const placeholder = "\u0000";
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, placeholder)
    .replace(/\*/g, "[^/]*")
    .replace(new RegExp(placeholder, "g"), ".*");
  return new RegExp("^" + escaped + "$");
}

export async function upsertProjects(projects: LocalProject[], userId: number) {
  const now = new Date();
  for (const p of projects) {
    const existing = await db
      .select()
      .from(schema.projectProfiles)
      .where(and(eq(schema.projectProfiles.userId, userId), eq(schema.projectProfiles.slug, p.slug)))
      .get();
    if (existing) {
      if (existing.profileHash !== p.profileHash || existing.active !== p.active || existing.path !== p.path) {
        const hashChanged = existing.profileHash !== p.profileHash;
        await db
          .update(schema.projectProfiles)
          .set({
            path: p.path,
            name: p.name,
            readmeMd: p.readmeMd,
            claudeMd: p.claudeMd,
            techSummary: p.techSummary,
            profileHash: p.profileHash,
            active: p.active,
            ...(hashChanged ? { searchKeywords: null } : {}),
            updatedAt: now,
          })
          .where(eq(schema.projectProfiles.id, existing.id));
      }
    } else {
      const defaultSensitivity = p.slug.startsWith("acme-") ? "high" : "low";
      await db.insert(schema.projectProfiles).values({
        userId,
        slug: p.slug,
        path: p.path,
        name: p.name,
        readmeMd: p.readmeMd,
        claudeMd: p.claudeMd,
        techSummary: p.techSummary,
        profileHash: p.profileHash,
        active: p.active,
        included: true,
        sensitivity: defaultSensitivity,
        updatedAt: now,
      });
    }
  }
}
