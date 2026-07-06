import { eq, and, inArray } from "drizzle-orm";
import { db, schema } from "../db/client";
import { embed, parseStoredEmbedding, parseStoredFacetEmbeddings, cosineSimilarity } from "../lib/embeddings";
import { isCodeFacet } from "../projects/immersion";
import { loadCurationMap, applyCuration } from "./curation";

const norm = (s: string) => s.toLowerCase();
const STOP = new Set(["the", "a", "an", "for", "to", "of", "in", "on", "we", "have", "has", "what", "did", "do", "does", "our", "my", "is", "are", "with", "and", "or", "about", "any", "use", "used", "using"]);
function tokens(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/[^a-z0-9.+#-]+/).filter((t) => t.length >= 3 && !STOP.has(t)))];
}
function keywordHits(text: string | null | undefined, toks: string[]): number {
  if (!text) return 0;
  const lc = text.toLowerCase();
  return toks.reduce((n, t) => n + (lc.includes(t) ? 1 : 0), 0);
}

export type RecallCapability = { capability: string; projects: string[]; provenance: string; score: number; paths: string[] };
export type RecallDecision = {
  repo: string; project: string | null; verdict: string; reasonCode: string | null;
  score: number | null; effort: string | null; oneLine: string | null; at: string | null; relevance: number;
};
export type RecallReport = { project: string; snippet: string; relevance: number };
export type RecallNote = { kind: string; nodeKey: string; note: string };
export type RecallResult = { query: string; capabilities: RecallCapability[]; decisions: RecallDecision[]; reports: RecallReport[]; notes: RecallNote[] };

export async function recall(userId: number, opts: { query: string; verdict?: string; limit?: number }): Promise<RecallResult> {
  const limit = opts.limit ?? 8;
  const toks = tokens(opts.query);
  let qvec: number[] | null = null;
  try { const r = await embed(opts.query); qvec = r?.vector ?? null; } catch { qvec = null; }

  const projects = await db.select().from(schema.projectProfiles)
    .where(and(eq(schema.projectProfiles.userId, userId), eq(schema.projectProfiles.active, true), eq(schema.projectProfiles.included, true)));
  const slugById = new Map(projects.map((p) => [p.id, p.slug]));

  const curations = await loadCurationMap(userId);
  const capAgg = new Map<string, { projects: Set<string>; best: number; provenance: string; paths: string[] }>();
  for (const p of projects) {
    for (const f of parseStoredFacetEmbeddings(p.facetEmbeddings ?? null)) {
      if (isCodeFacet(f)) continue;
      const curated = applyCuration(f.label, f.provenance ?? "inferred", curations);
      if (!curated) continue;
      const effLabel = curated.label;
      const effProv = curated.provenance;
      const kw = keywordHits(effLabel, toks);
      const sem = qvec ? cosineSimilarity(qvec, f.vec) : 0;
      const score = kw * 0.5 + (Number.isFinite(sem) ? Math.max(0, sem) : 0);
      if (kw === 0 && sem < 0.45) continue;
      const key = norm(effLabel);
      const cur = capAgg.get(key) ?? { projects: new Set<string>(), best: 0, provenance: effProv, paths: [] };
      cur.projects.add(p.slug);
      cur.best = Math.max(cur.best, score);
      const order: Record<string, number> = { grounded: 3, extracted: 2, inferred: 1, ambiguous: 0 };
      if ((order[effProv] ?? 1) > (order[cur.provenance] ?? 1)) cur.provenance = effProv;
      for (const path of f.paths ?? []) {
        const entry = `${p.slug}: ${path}`;
        if (cur.paths.length < 6 && !cur.paths.includes(entry)) cur.paths.push(entry);
      }
      capAgg.set(key, cur);
    }
  }
  const capabilities: RecallCapability[] = [...capAgg.entries()]
    .map(([label, v]) => ({ capability: label, projects: [...v.projects], provenance: v.provenance, score: v.best, paths: v.paths }))
    .sort((a, b) => b.score - a.score).slice(0, limit);

  const reports: RecallReport[] = [];
  if (toks.length > 0) {
    for (const p of projects) {
      if (!p.agentReport) continue;
      let bestPara: string | null = null;
      let bestHits = 0;
      for (const para of p.agentReport.split(/\n{2,}/)) {
        const trimmed = para.trim();
        if (trimmed.length < 40) continue;
        const hits = keywordHits(trimmed, toks);
        if (hits > bestHits) { bestHits = hits; bestPara = trimmed; }
      }
      if (bestPara && bestHits > 0) {
        reports.push({
          project: p.slug,
          snippet: bestPara.length > 500 ? `${bestPara.slice(0, 500)}…` : bestPara,
          relevance: bestHits,
        });
      }
    }
    reports.sort((a, b) => b.relevance - a.relevance);
    reports.length = Math.min(reports.length, 3);
  }

  const events = await db.select({
    repoId: schema.triageEvents.repoId, projectId: schema.triageEvents.projectId, verdict: schema.triageEvents.verdict,
    score: schema.triageEvents.score, effortBand: schema.triageEvents.effortBand, oneLine: schema.triageEvents.oneLine,
    writeup: schema.triageEvents.writeup, reasonCode: schema.triageEvents.reasonCode, matchedFacet: schema.triageEvents.matchedFacet,
    createdAt: schema.triageEvents.createdAt, id: schema.triageEvents.id,
  }).from(schema.triageEvents).where(eq(schema.triageEvents.userId, userId));
  const latest = new Map<string, typeof events[number]>();
  const repoIds = new Set<number>();
  for (const e of events) {
    repoIds.add(e.repoId);
    const k = `${e.projectId ?? "g"}:${e.repoId}`;
    const prev = latest.get(k);
    if (!prev || (e.createdAt?.getTime() ?? 0) > (prev.createdAt?.getTime() ?? 0)) latest.set(k, e);
  }
  const repoIdList = [...repoIds];
  const repoRows: Array<{ id: number; owner: string; name: string }> = [];
  for (let i = 0; i < repoIdList.length; i += 500) {
    const chunk = repoIdList.slice(i, i + 500);
    if (!chunk.length) continue;
    repoRows.push(...await db.select({ id: schema.repos.id, owner: schema.repos.owner, name: schema.repos.name })
      .from(schema.repos).where(inArray(schema.repos.id, chunk)));
  }
  const repoById = new Map(repoRows.map((r) => [r.id, r]));

  const embByFullName = new Map<string, number[]>();
  if (qvec) {
    const fullNames = [...latest.values()]
      .map((e) => { const r = repoById.get(e.repoId); return r ? `${r.owner}/${r.name}` : null; })
      .filter((x): x is string => x !== null);
    for (let i = 0; i < fullNames.length; i += 500) {
      const chunk = fullNames.slice(i, i + 500);
      if (!chunk.length) continue;
      const rows = await db.select({ fullName: schema.catalogueRepos.fullName, embedding: schema.catalogueRepos.embedding })
        .from(schema.catalogueRepos).where(inArray(schema.catalogueRepos.fullName, chunk));
      for (const c of rows) { const emb = parseStoredEmbedding(c.embedding ?? null); if (emb) embByFullName.set(c.fullName, emb); }
    }
  }

  const decisions: RecallDecision[] = [];
  for (const e of latest.values()) {
    if (opts.verdict && e.verdict !== opts.verdict) continue;
    const repo = repoById.get(e.repoId); if (!repo) continue;
    const fullName = `${repo.owner}/${repo.name}`;
    let rel = keywordHits(fullName, toks) + keywordHits(e.matchedFacet, toks) + keywordHits(e.oneLine, toks) * 0.5 + keywordHits(e.writeup, toks) * 0.25;
    if (qvec) {
      const emb = embByFullName.get(fullName) ?? null;
      if (emb) { const c = cosineSimilarity(qvec, emb); if (Number.isFinite(c)) rel += Math.max(0, c); }
    }
    if (rel === 0 && !(opts.verdict && toks.length === 0)) continue;
    decisions.push({
      repo: fullName, project: e.projectId != null ? slugById.get(e.projectId) ?? null : null,
      verdict: e.verdict, reasonCode: e.reasonCode, score: e.score, effort: e.effortBand, oneLine: e.oneLine,
      at: e.createdAt?.toISOString() ?? null, relevance: rel,
    });
  }
  decisions.sort((a, b) => b.relevance - a.relevance);
  decisions.length = Math.min(decisions.length, limit);

  const noteRows = await db.select().from(schema.nodeNotes).where(eq(schema.nodeNotes.userId, userId));
  const notes: RecallNote[] = noteRows
    .map((n) => ({ n, rel: keywordHits(n.note, toks) + keywordHits(n.nodeKey, toks) * 2 }))
    .filter((x) => x.rel > 0)
    .sort((a, b) => b.rel - a.rel)
    .slice(0, 4)
    .map((x) => ({ kind: x.n.kind, nodeKey: x.n.nodeKey, note: x.n.note }));

  return { query: opts.query, capabilities, decisions, reports, notes };
}
