import { db, schema } from "../db/client";
import { eq, and, isNotNull } from "drizzle-orm";
import { isSeedCapability } from "./seed-capabilities";
import { embed, embedBatch, candidateEmbeddingText, cleanReadmeHead, serialiseEmbedding, facetEmbeddingText } from "../lib/embeddings";
import { inferRepoShape } from "../fetchers/repo-shape";
import { looksLikeHype } from "./derive-capabilities";
import { classifyRepos, KEEP_KINDS, type RepoKind } from "./classify";
import { type Modality } from "../projects/modality";
import { readRunOrEnv } from "../analyzer/run-context";
import { testUserIds } from "../lib/test-cohort";

const MIN_STARS = Math.max(0, parseInt(process.env.REPLEN_CATALOGUE_MIN_STARS ?? "80", 10) || 80);
const PER_CAPABILITY = Math.max(1, parseInt(process.env.REPLEN_CATALOGUE_PER_CAPABILITY ?? "8", 10) || 8);
const REFRESH_DAYS = (() => {
  const v = parseInt(process.env.REPLEN_CATALOGUE_REFRESH_DAYS ?? "14", 10);
  return Number.isFinite(v) && v >= 0 ? v : 14;
})();
const MAX_SEARCHES_PER_RUN = Math.max(0, parseInt(process.env.REPLEN_CATALOGUE_MAX_SEARCHES ?? "8", 10) || 8);

const GENERIC = new Set([
  "data", "api", "apis", "web", "app", "ui", "backend", "frontend", "database",
  "cli", "tooling", "testing", "automation", "integration", "platform",
  "python", "javascript", "typescript", "java", "rust", "go", "node",
]);

function usableLabel(label: string): boolean {
  const t = label.trim();
  if (t.length < 3 || t.length > 40) return false;
  if (t.split(/\s+/).length > 4) return false;
  if (GENERIC.has(t.toLowerCase())) return false;
  return true;
}

type RepoHit = {
  fullName: string; owner: string; name: string; description: string | null;
  url: string; topics: string[]; stars: number | null; language: string | null;
  shape: string; pushedAt: Date | null; createdAt: Date | null;
};

export async function refreshCatalogue(labels: string[]): Promise<{ searched: number; upserted: number }> {
  const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const raw of labels) {
    if (!usableLabel(raw)) continue;
    const key = raw.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(key);
  }
  if (candidates.length === 0) return { searched: 0, upserted: 0 };

  const staleThreshold = Date.now() - REFRESH_DAYS * 24 * 3600 * 1000;
  const toRefresh: string[] = [];
  for (const label of candidates) {
    const row = await db.select().from(schema.catalogueCapabilities).where(eq(schema.catalogueCapabilities.label, label)).get();
    if (row && row.lastRefreshedAt.getTime() > staleThreshold) continue;
    toRefresh.push(label);
    if (toRefresh.length >= MAX_SEARCHES_PER_RUN) break;
  }
  if (toRefresh.length === 0) return { searched: 0, upserted: 0 };

  const SEARCH_DELAY_MS = Math.max(0, parseInt(process.env.REPLEN_CATALOGUE_SEARCH_DELAY_MS ?? "1500", 10) || 1500);
  let upserted = 0;
  for (let i = 0; i < toRefresh.length; i++) {
    const label = toRefresh[i];
    if (i > 0 && SEARCH_DELAY_MS > 0) await new Promise((r) => setTimeout(r, SEARCH_DELAY_MS));
    let hits: RepoHit[] = [];
    try {
      hits = await searchGithub(label, ghToken);
    } catch (e) {
      console.warn(`[catalogue] search "${label}" failed:`, (e as Error).message);
    }
    if (hits.length > 0) {
      const cls = await classifyRepos(hits.map((h) => ({ fullName: h.fullName, description: h.description, topics: h.topics, stars: h.stars })));
      const keep = hits.map((h, i) => ({ h, kind: cls[i].kind, modality: cls[i].modality, summary: cls[i].summary })).filter((x) => x.kind === "unknown" || KEEP_KINDS.has(x.kind));
      if (keep.length > 0) {
        const readmeHeads: Array<string | null> = [];
        for (const { h } of keep) {
          const existing = await db.select({ readmeHead: schema.catalogueRepos.readmeHead })
            .from(schema.catalogueRepos).where(eq(schema.catalogueRepos.fullName, h.fullName)).get();
          readmeHeads.push(existing?.readmeHead ?? await fetchReadmeHead(h.fullName, ghToken));
        }
        const vecs = await embedBatch(keep.map(({ h, summary }, i) =>
          candidateEmbeddingText({ title: h.fullName, description: h.description, topics: h.topics, repoShape: h.shape, primaryLanguage: h.language, readmeHead: readmeHeads[i], capabilitySummary: summary }),
        ));
        for (let i = 0; i < keep.length; i++) {
          await upsertRepo(keep[i].h, label, vecs[i]?.vector ?? null, keep[i].kind, keep[i].modality, readmeHeads[i]);
          upserted++;
        }
      }
    }
    const now = new Date();
    const labelVec = await embed(facetEmbeddingText(label));
    const existing = await db.select().from(schema.catalogueCapabilities).where(eq(schema.catalogueCapabilities.label, label)).get();
    if (existing) {
      await db.update(schema.catalogueCapabilities).set({
        lastRefreshedAt: now, repoCount: hits.length,
        embedding: labelVec ? serialiseEmbedding(labelVec.vector) : existing.embedding,
      }).where(eq(schema.catalogueCapabilities.label, label));
    } else {
      await db.insert(schema.catalogueCapabilities).values({
        label, lastRefreshedAt: now, repoCount: hits.length,
        embedding: labelVec ? serialiseEmbedding(labelVec.vector) : null,
      });
    }
  }
  console.log(`[catalogue] refreshed ${toRefresh.length} capabilit${toRefresh.length === 1 ? "y" : "ies"} → ${upserted} repos upserted`);
  return { searched: toRefresh.length, upserted };
}

export async function reapUnsharedCapabilities(
  K = Math.max(2, parseInt(process.env.REPLEN_CATALOGUE_MIN_USERS ?? "2", 10) || 2),
): Promise<number> {
  const testUids = await testUserIds();
  const rows = await db
    .select({ uid: schema.projectProfiles.userId, summaryJson: schema.projectProfiles.summaryJson })
    .from(schema.projectProfiles)
    .where(and(eq(schema.projectProfiles.active, true), eq(schema.projectProfiles.included, true)));
  const usersByLabel = new Map<string, Set<number>>();
  for (const p of rows) {
    if (!p.summaryJson || p.uid == null || testUids.has(p.uid)) continue;
    let caps: string[] = [];
    try { caps = (JSON.parse(p.summaryJson) as { capabilityTags?: string[] }).capabilityTags ?? []; } catch { continue; }
    for (const c of caps) {
      if (typeof c !== "string") continue;
      const k = c.toLowerCase();
      let s = usersByLabel.get(k);
      if (!s) { s = new Set(); usersByLabel.set(k, s); }
      s.add(p.uid);
    }
  }
  const cats = await db.select({ label: schema.catalogueCapabilities.label }).from(schema.catalogueCapabilities);
  let reaped = 0;
  for (const { label } of cats) {
    if (isSeedCapability(label)) continue;
    if ((usersByLabel.get(label.toLowerCase())?.size ?? 0) < K) {
      await db.delete(schema.catalogueCapabilities).where(eq(schema.catalogueCapabilities.label, label));
      reaped++;
    }
  }
  if (reaped) console.log(`[catalogue] reaped ${reaped} shared capabilit${reaped === 1 ? "y" : "ies"} that fell below k=${K}`);
  return reaped;
}

async function upsertRepo(h: RepoHit, label: string, vector: number[] | null, kind: RepoKind, modality: Modality[], readmeHead: string | null): Promise<void> {
  const now = new Date();
  const modalityJson = modality.length ? JSON.stringify(modality) : null;
  const existing = await db.select().from(schema.catalogueRepos).where(eq(schema.catalogueRepos.fullName, h.fullName)).get();
  if (existing) {
    let caps: string[] = [];
    try { caps = existing.capabilities ? JSON.parse(existing.capabilities) : []; } catch { caps = []; }
    if (!caps.map((c) => c.toLowerCase()).includes(label)) caps.push(label);
    await db.update(schema.catalogueRepos).set({
      description: h.description, url: h.url, topics: JSON.stringify(h.topics), stars: h.stars,
      primaryLanguage: h.language, repoShape: h.shape, pushedAt: h.pushedAt, createdAt: h.createdAt,
      kind: kind === "unknown" ? existing.kind : kind,
      modality: modalityJson ?? existing.modality,
      readmeHead: readmeHead ?? existing.readmeHead,
      embedding: vector ? serialiseEmbedding(vector) : existing.embedding,
      capabilities: JSON.stringify(caps.slice(0, 20)), lastSeen: now, updatedAt: now,
    }).where(eq(schema.catalogueRepos.id, existing.id));
  } else {
    await db.insert(schema.catalogueRepos).values({
      fullName: h.fullName, owner: h.owner, name: h.name, description: h.description, url: h.url,
      topics: JSON.stringify(h.topics), stars: h.stars, primaryLanguage: h.language, repoShape: h.shape,
      license: null, pushedAt: h.pushedAt, createdAt: h.createdAt, kind, modality: modalityJson,
      readmeHead,
      embedding: vector ? serialiseEmbedding(vector) : null,
      capabilities: JSON.stringify([label]), firstSeen: now, lastSeen: now, updatedAt: now,
    });
  }
}

export async function promoteCandidatesToCatalogue(): Promise<{ promoted: number }> {
  const K = Math.max(2, parseInt(process.env.REPLEN_CATALOGUE_MIN_USERS ?? "2", 10) || 2);
  const CAP = Math.max(0, parseInt(process.env.REPLEN_CATALOGUE_PROMOTE_CAP ?? "40", 10) || 40);
  const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");

  const testUids = await testUserIds();
  const rows = await db
    .select({ githubUrl: schema.candidates.githubUrl, userId: schema.candidates.userId })
    .from(schema.candidates)
    .where(isNotNull(schema.candidates.githubUrl));
  const byRepo = new Map<string, Set<number>>();
  for (const r of rows) {
    const m = r.githubUrl?.toLowerCase().match(/github\.com\/([^/]+\/[^/#?]+)/);
    if (!m || r.userId == null || testUids.has(r.userId)) continue;
    const fn = m[1].replace(/\.git$/, "");
    let s = byRepo.get(fn);
    if (!s) { s = new Set(); byRepo.set(fn, s); }
    s.add(r.userId);
  }
  const qualified = [...byRepo.entries()].filter(([, users]) => users.size >= K).map(([fn]) => fn);
  if (qualified.length === 0) return { promoted: 0 };

  const already = new Set(
    (await db.select({ fullName: schema.catalogueRepos.fullName }).from(schema.catalogueRepos))
      .map((r) => r.fullName.toLowerCase()),
  );
  const todo = qualified.filter((fn) => !already.has(fn)).slice(0, CAP);
  let promoted = 0;
  for (const fn of todo) {
    const hit = await fetchRepoMeta(fn, ghToken);
    if (!hit) continue;
    const [cls] = await classifyRepos([{ fullName: hit.fullName, description: hit.description, topics: hit.topics, stars: hit.stars }]);
    if (!cls || !(cls.kind === "unknown" || KEEP_KINDS.has(cls.kind))) continue;
    const readmeHead = await fetchReadmeHead(fn, ghToken);
    const vec = await embed(candidateEmbeddingText({
      title: hit.fullName, description: hit.description, topics: hit.topics,
      repoShape: hit.shape, primaryLanguage: hit.language, readmeHead, capabilitySummary: cls.summary,
    }));
    const label = (hit.topics.find((t) => t && t.length > 2) ?? hit.language ?? "discovered").toLowerCase();
    await upsertRepo(hit, label, vec?.vector ?? null, cls.kind, cls.modality, readmeHead);
    promoted++;
  }
  if (promoted > 0) console.log(`[catalogue] promoted ${promoted} k-anon candidate(s) (≥${K} users) into the catalogue`);
  return { promoted };
}

async function fetchRepoMeta(fullName: string, token: string | undefined): Promise<RepoHit | null> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json", "user-agent": "replen/catalogue", "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const res = await fetch(`https://api.github.com/repos/${fullName}`, { headers, signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = (await res.json()) as Record<string, unknown>;
    const [owner, name] = fullName.split("/");
    return {
      fullName, owner: owner ?? "", name: name ?? "",
      description: typeof j.description === "string" ? j.description : null,
      url: typeof j.html_url === "string" ? j.html_url : `https://github.com/${fullName}`,
      topics: Array.isArray(j.topics) ? (j.topics as unknown[]).filter((t): t is string => typeof t === "string") : [],
      stars: typeof j.stargazers_count === "number" ? j.stargazers_count : null,
      language: typeof j.language === "string" ? j.language : null,
      shape: "unknown",
      pushedAt: typeof j.pushed_at === "string" ? new Date(j.pushed_at) : null,
      createdAt: typeof j.created_at === "string" ? new Date(j.created_at) : null,
    };
  } catch {
    return null;
  }
}

export async function fetchReadmeHead(fullName: string, token: string | undefined): Promise<string | null> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github.raw+json",
    "user-agent": "replen/catalogue",
    "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const res = await fetch(`https://api.github.com/repos/${fullName}/readme`, { headers, signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return cleanReadmeHead(await res.text());
  } catch {
    return null;
  }
}

async function searchGithub(label: string, token: string | undefined): Promise<RepoHit[]> {
  const q = `${label} stars:>=${MIN_STARS} archived:false`;
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_CAPABILITY}`;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "replen/catalogue",
    "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
  const out: RepoHit[] = [];
  for (const item of json.items ?? []) {
    const fullName = String(item.full_name ?? "");
    const [owner, name] = fullName.split("/");
    if (!owner || !name) continue;
    const description = item.description ? String(item.description).trim() : null;
    const topics = Array.isArray(item.topics) ? (item.topics as unknown[]).filter((t): t is string => typeof t === "string") : [];
    const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
    const language = typeof item.language === "string" ? item.language : null;
    const shape = inferRepoShape({ name, description, topics });
    if (shape === "aggregator" || shape === "template") continue;
    if (looksLikeHype(name, description)) continue;
    out.push({
      fullName, owner, name, description,
      url: `https://github.com/${fullName}`,
      topics, stars, language,
      shape,
      pushedAt: item.pushed_at ? new Date(String(item.pushed_at)) : null,
      createdAt: item.created_at ? new Date(String(item.created_at)) : null,
    });
  }
  return out;
}
