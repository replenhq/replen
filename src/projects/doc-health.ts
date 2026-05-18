import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export const THIN_README_CHARS = 500;

const ROOT_DOC_NAMES = [
  "README.md",
  "readme.md",
  "Readme.md",
  "SPEC.md",
  "ARCHITECTURE.md",
  "DESIGN.md",
  "CHANGELOG.md",
  "ROADMAP.md",
  "PRODUCT_PLAN.md",
  "PLAN.md",
];
const AI_HANDOVER_NAMES = [
  "CLAUDE.md",
  "AGENTS.md",
  "HANDOVER.md",
  "HANDOFF.md",
  "GEMINI.md",
  "COPILOT.md",
  ".cursorrules",
  ".windsurfrules",
];

export type DocFile = {
  path: string;
  bytes: number;
  mtimeMs: number;
  ageDays: number;
  stale: boolean;
};

export type DocHealth = {
  filesFound: DocFile[];
  hasReadme: boolean;
  readmeBytes: number;
  hasAiHandover: boolean;
  hasDocsDir: boolean;
  docsDirFileCount: number;
  staleFiles: DocFile[];
  totalBytes: number;
  score: number;
  scoreBreakdown: {
    readme: number;
    aiHandover: number;
    docsDir: number;
    freshness: number;
  };
  verdict: "excellent" | "good" | "needs-work" | "sparse";
  reasons: string[];
};

export async function assessDocHealth(projectPath: string): Promise<DocHealth> {
  const now = Date.now();
  const filesFound: DocFile[] = [];
  let readmeBytes = 0;
  let hasReadme = false;
  let hasAiHandover = false;

  for (const name of [...ROOT_DOC_NAMES, ...AI_HANDOVER_NAMES]) {
    const file = await statIfExists(join(projectPath, name));
    if (!file) continue;
    const ageDays = (now - file.mtimeMs) / (24 * 60 * 60 * 1000);
    filesFound.push({
      path: name,
      bytes: file.bytes,
      mtimeMs: file.mtimeMs,
      ageDays,
      stale: now - file.mtimeMs > STALE_AFTER_MS,
    });
    if (/^readme\.md$/i.test(name)) {
      hasReadme = true;
      readmeBytes = Math.max(readmeBytes, file.bytes);
    }
    if (AI_HANDOVER_NAMES.includes(name)) {
      hasAiHandover = true;
    }
  }

  const docsDirFiles = await walkDocsDir(join(projectPath, "docs"), 50);
  for (const f of docsDirFiles) {
    const ageDays = (now - f.mtimeMs) / (24 * 60 * 60 * 1000);
    filesFound.push({
      path: `docs/${f.relPath}`,
      bytes: f.bytes,
      mtimeMs: f.mtimeMs,
      ageDays,
      stale: now - f.mtimeMs > STALE_AFTER_MS,
    });
  }
  const docsDirFileCount = docsDirFiles.length;
  const hasDocsDir = docsDirFileCount > 0;

  const staleFiles = filesFound.filter((f) => f.stale);
  const totalBytes = filesFound.reduce((s, f) => s + f.bytes, 0);

  const readmeScore = hasReadme
    ? readmeBytes >= THIN_README_CHARS
      ? 30
      : Math.round((readmeBytes / THIN_README_CHARS) * 30)
    : 0;
  const aiHandoverScore = hasAiHandover ? 25 : 0;
  const docsDirScore = hasDocsDir ? (docsDirFileCount >= 3 ? 20 : Math.round((docsDirFileCount / 3) * 20)) : 0;
  const freshnessScore =
    filesFound.length === 0
      ? 0
      : staleFiles.length === 0
        ? 25
        : Math.round(25 * (1 - staleFiles.length / filesFound.length));

  const score = readmeScore + aiHandoverScore + docsDirScore + freshnessScore;
  const verdict: DocHealth["verdict"] =
    score >= 80 ? "excellent" : score >= 60 ? "good" : score >= 40 ? "needs-work" : "sparse";

  const reasons: string[] = [];
  if (!hasReadme) reasons.push("no README.md");
  else if (readmeBytes < THIN_README_CHARS) reasons.push(`README is only ${readmeBytes} chars`);
  if (!hasAiHandover) reasons.push("no CLAUDE.md / AGENTS.md");
  if (!hasDocsDir) reasons.push("no docs/ section");
  if (staleFiles.length > 0) {
    const oldest = staleFiles.reduce((a, b) => (a.ageDays > b.ageDays ? a : b));
    reasons.push(
      `${staleFiles.length} stale doc${staleFiles.length === 1 ? "" : "s"} (oldest: ${oldest.path}, ${Math.round(oldest.ageDays)}d)`,
    );
  }

  return {
    filesFound,
    hasReadme,
    readmeBytes,
    hasAiHandover,
    hasDocsDir,
    docsDirFileCount,
    staleFiles,
    totalBytes,
    score,
    scoreBreakdown: {
      readme: readmeScore,
      aiHandover: aiHandoverScore,
      docsDir: docsDirScore,
      freshness: freshnessScore,
    },
    verdict,
    reasons,
  };
}

async function statIfExists(absPath: string): Promise<{ bytes: number; mtimeMs: number } | null> {
  try {
    const s = await stat(absPath);
    if (!s.isFile()) return null;
    return { bytes: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

async function walkDocsDir(
  docsDirPath: string,
  cap: number,
): Promise<Array<{ relPath: string; bytes: number; mtimeMs: number }>> {
  const out: Array<{ relPath: string; bytes: number; mtimeMs: number }> = [];
  async function walk(rel: string) {
    if (out.length >= cap) return;
    const abs = rel ? join(docsDirPath, rel) : docsDirPath;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= cap) return;
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(childRel);
        continue;
      }
      if (!e.isFile()) continue;
      if (!/\.(md|mdx)$/i.test(e.name)) continue;
      const s = await statIfExists(join(docsDirPath, childRel));
      if (s) out.push({ relPath: childRel, bytes: s.bytes, mtimeMs: s.mtimeMs });
    }
  }
  await walk("");
  return out;
}
