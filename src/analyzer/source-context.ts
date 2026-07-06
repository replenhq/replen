import { buildIndex, findFreshIndex, loadIndex, searchLoadedIndex, type SearchHit } from "../lib/repo-index";
import { shallowClone } from "../lib/repo-index/clone";
import { scoreTargetedCandidate, type TargetedAssessment, type TargetedAttribution } from "./score-targeted";
import type { SafetyReport } from "../scanner/safety";
import type { LocalProject } from "../projects/loader";
import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";
import { repoCiMatch } from "../lib/resolve-repo";

export type SourceExcerptOpts = {
  maxExcerpts?: number;
  maxBytesPerExcerpt?: number;
};

const DEFAULT_MAX_EXCERPTS = 8;
const DEFAULT_MAX_BYTES = 700;

export async function ensureRepoIndex(
  repoId: number,
  path: string,
  opts: { readmeSha?: string | null } = {},
): Promise<number> {
  const fresh = await findFreshIndex(repoId, opts.readmeSha ?? null);
  if (fresh) return fresh.indexId;
  const built = await buildIndex(repoId, path, { readmeSha: opts.readmeSha });
  return built.indexId;
}

export async function retrieveSourceExcerpts(
  indexId: number,
  attribution: { outcome: string; matchedTerm: string },
  techSummary: string | null,
  opts: SourceExcerptOpts = {},
): Promise<{ excerpts: FormattedExcerpt[]; queries: string[] }> {
  const maxExcerpts = opts.maxExcerpts ?? DEFAULT_MAX_EXCERPTS;
  const maxBytes = opts.maxBytesPerExcerpt ?? DEFAULT_MAX_BYTES;

  const queries: string[] = [];
  const seen = new Set<string>();
  const push = (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(trimmed);
  };
  push(attribution.outcome);
  push(attribution.matchedTerm);
  if (techSummary) {
    push(techSummary.slice(0, 200));
  }

  const perQueryTopK = Math.max(maxExcerpts, 6);
  const index = await loadIndex(indexId);
  const merged = new Map<number, SearchHit>();
  for (const q of queries) {
    const hits = await searchLoadedIndex(index, q, perQueryTopK);
    for (const h of hits) {
      const existing = merged.get(h.chunkId);
      if (!existing || h.score > existing.score) merged.set(h.chunkId, h);
    }
  }

  const byFile = new Map<string, SearchHit>();
  for (const h of merged.values()) {
    const existing = byFile.get(h.filePath);
    if (!existing || h.score > existing.score) byFile.set(h.filePath, h);
  }
  const ranked = Array.from(byFile.values()).sort((a, b) => b.score - a.score).slice(0, maxExcerpts);

  const excerpts: FormattedExcerpt[] = ranked.map((h) => ({
    filePath: h.filePath,
    startLine: h.startLine,
    endLine: h.endLine,
    language: h.language,
    score: h.score,
    content: truncateMiddle(h.content, maxBytes),
  }));
  return { excerpts, queries };
}

export type FormattedExcerpt = {
  filePath: string;
  startLine: number;
  endLine: number;
  language: string | null;
  score: number;
  content: string;
};

export function renderSourceBlock(excerpts: FormattedExcerpt[]): string | null {
  if (excerpts.length === 0) return null;
  const parts: string[] = [
    `## Candidate repo: source excerpts`,
    ``,
    `The following code excerpts were retrieved from the candidate repo's source via BM25 search using the outcome and matched term as queries. Use them to verify whether the repo actually does what the README claims — especially when the README is sparse or generic. A repo that pattern-matches on keywords in its README but has no corresponding source is likely not a real fit.`,
    ``,
  ];
  for (const e of excerpts) {
    parts.push(`### ${e.filePath}:${e.startLine}-${e.endLine}${e.language ? ` (${e.language})` : ""}`);
    parts.push("```");
    parts.push(e.content);
    parts.push("```");
    parts.push("");
  }
  return parts.join("\n");
}

function truncateMiddle(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const half = Math.floor((maxBytes - 12) / 2);
  return `${s.slice(0, half)}\n… [truncated] …\n${s.slice(-half)}`;
}

export async function scoreWithSourceVerification(
  safety: SafetyReport,
  project: LocalProject,
  attribution: TargetedAttribution,
  opts: { token?: string | null; force?: boolean; forceApproach?: "cleanroom-rebuild" } = {},
): Promise<TargetedAssessment | null> {
  const baseline = await scoreTargetedCandidate(safety, project, attribution, { forceApproach: opts.forceApproach });
  if (!baseline) return null;

  if (!opts.force && baseline.relevance === "general-awareness") return baseline;

  const owner = safety.meta.owner;
  const name = safety.meta.name;
  const existing = await db
    .select({ id: schema.repos.id })
    .from(schema.repos)
    .where(repoCiMatch(owner, name))
    .get();
  if (!existing) return baseline;
  const repoId = existing.id;

  let cloned: Awaited<ReturnType<typeof shallowClone>> | null = null;
  try {
    cloned = await shallowClone(owner, name, { token: opts.token });
    const indexId = await ensureRepoIndex(repoId, cloned.path, { readmeSha: safety.readmeSha });
    const { excerpts } = await retrieveSourceExcerpts(
      indexId,
      { outcome: attribution.outcome, matchedTerm: attribution.matchedTerm },
      project.techSummary,
    );
    if (excerpts.length === 0) return baseline;
    const verified = await scoreTargetedCandidate(safety, project, attribution, {
      sourceExcerpts: excerpts,
      forceApproach: opts.forceApproach,
    });
    return verified ?? baseline;
  } catch (err) {
    console.warn(`[source-verify] ${owner}/${name} → ${project.slug}: ${(err as Error).message}`);
    return baseline;
  } finally {
    if (cloned) await cloned.cleanup();
  }
}
