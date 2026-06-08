import { db, schema } from "../db/client";
import { desc, isNotNull } from "drizzle-orm";
import { cosineSimilarity, parseStoredEmbedding, type FacetEmbedding } from "../lib/embeddings";
import { KEEP_KINDS, RISING_KINDS, type RepoKind } from "./classify";

export type CatalogueMatch = {
  fullName: string;
  owner: string;
  name: string;
  description: string | null;
  url: string | null;
  stars: number | null;
  language: string | null;
  license: string | null;
  topics: string[];
  repoShape: string | null;
  cosine: number;
  matchedFacet: string | null;
  matchedRepo: string | null;
  ageDays: number | null;
  rising: boolean;
};

const PLATFORM_LOCKED = new Set(["java", "kotlin", "swift", "objective-c", "objective-c++", "dart", "c#", "scala", "groovy"]);
const JS_FAMILY = new Set(["javascript", "typescript", "coffeescript"]);
const CROSS_LANG_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_CROSSLANG_PENALTY ?? "0.06"));

function languagePenalty(projectLangs: Set<string>, repoLang: string | null): number {
  if (!repoLang || projectLangs.size === 0) return 0;
  const rl = repoLang.toLowerCase();
  if (projectLangs.has(rl)) return 0;
  if (JS_FAMILY.has(rl) && [...projectLangs].some((l) => JS_FAMILY.has(l))) return 0;
  if (PLATFORM_LOCKED.has(rl)) return Infinity;
  return CROSS_LANG_PENALTY;
}

const RECENCY_MONTHS = Math.max(1, parseInt(process.env.REPLEN_CATALOGUE_RECENCY_MONTHS ?? "12", 10) || 12);
const RECENCY_MAX_BOOST = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_RECENCY_BOOST ?? "0.08"));
const RISING_MONTHS = Math.max(1, parseInt(process.env.REPLEN_CATALOGUE_RISING_MONTHS ?? "9", 10) || 9);

function recencyBoost(ageDays: number | null): number {
  if (ageDays == null || ageDays < 0) return 0;
  const windowDays = RECENCY_MONTHS * 30;
  if (ageDays >= windowDays) return 0;
  return RECENCY_MAX_BOOST * (1 - ageDays / windowDays);
}

const SCAN_CAP = Math.max(100, parseInt(process.env.REPLEN_CATALOGUE_SCAN_CAP ?? "4000", 10) || 4000);

export async function catalogueMatches(opts: {
  projectEmbedding: number[] | null;
  projectFacets: FacetEmbedding[];
  minCosine: number;
  competitorCentroid: number;
  facetLead: number;
  excludeFullNames: Set<string>;
  projectLanguages: Set<string>;
  knownDeps: Set<string>;
  limit: number;
}): Promise<CatalogueMatch[]> {
  const { projectEmbedding, projectFacets, minCosine, competitorCentroid, facetLead, excludeFullNames, projectLanguages, knownDeps, limit } = opts;
  if (!projectEmbedding && projectFacets.length === 0) return [];

  const rows = await db
    .select()
    .from(schema.catalogueRepos)
    .where(isNotNull(schema.catalogueRepos.embedding))
    .orderBy(desc(schema.catalogueRepos.stars))
    .limit(SCAN_CAP);

  const out: CatalogueMatch[] = [];
  for (const r of rows) {
    if (excludeFullNames.has(r.fullName.toLowerCase())) continue;
    if (knownDeps.size > 0 && (knownDeps.has(r.name.toLowerCase()) || knownDeps.has(r.owner.toLowerCase()))) continue;
    const emb = parseStoredEmbedding(r.embedding);
    if (!emb) continue;

    const centroidCos = projectEmbedding ? cosineSimilarity(projectEmbedding, emb) : NaN;
    const cVal = Number.isFinite(centroidCos) ? centroidCos : -Infinity;

    let bestFacet = -Infinity;
    let bestFacetLabel: string | null = null;
    let bestFacetRepo: string | undefined;
    for (const f of projectFacets) {
      const s = cosineSimilarity(f.vec, emb);
      if (Number.isFinite(s) && s > bestFacet) { bestFacet = s; bestFacetLabel = f.label; bestFacetRepo = f.repo; }
    }

    const cosine = Math.max(cVal, bestFacet);
    const langPen = languagePenalty(projectLanguages, r.primaryLanguage);
    if (langPen === Infinity) continue;
    if (!Number.isFinite(cosine) || cosine - langPen < minCosine) continue;

    const facetLeads = Number.isFinite(bestFacet) && bestFacet >= cVal + facetLead;
    if (r.repoShape === "app" && Number.isFinite(centroidCos) && centroidCos >= competitorCentroid && !facetLeads) continue;

    const kind = (r.kind ?? "unknown") as RepoKind;
    if (r.kind && !KEEP_KINDS.has(kind)) continue;

    const facetLed = bestFacetLabel !== null && Number.isFinite(bestFacet) && bestFacet >= cVal;
    const matchedFacet = facetLed ? bestFacetLabel : null;
    const matchedRepo = facetLed ? (bestFacetRepo ?? null) : null;
    let topics: string[] = [];
    try { topics = r.topics ? JSON.parse(r.topics) : []; } catch { }

    const ageDays = r.createdAt ? Math.floor((Date.now() - r.createdAt.getTime()) / 86_400_000) : null;
    const recencyEligible = RISING_KINDS.has(kind);
    out.push({
      fullName: r.fullName, owner: r.owner, name: r.name, description: r.description,
      url: r.url, stars: r.stars, language: r.primaryLanguage, license: r.license,
      topics, repoShape: r.repoShape, cosine, matchedFacet, matchedRepo,
      ageDays, rising: recencyEligible && ageDays != null && ageDays <= RISING_MONTHS * 30,
    });
  }

  const score = (m: CatalogueMatch) => m.cosine + (m.rising ? recencyBoost(m.ageDays) : 0) - languagePenalty(projectLanguages, m.language);
  out.sort((a, b) => score(b) - score(a));
  return out.slice(0, limit);
}

export type AdjacentMatch = CatalogueMatch & {
  adjacentTo: string;
  adjacentCapability: string;
};

export async function adjacentMatches(opts: {
  projectFacets: FacetEmbedding[];
  ownedCapabilities: Set<string>;
  excludeFullNames: Set<string>;
  adjLo: number;
  adjHi: number;
  maxCapabilities: number;
  competitorCentroid: number;
  limit: number;
}): Promise<AdjacentMatch[]> {
  const { projectFacets, ownedCapabilities, excludeFullNames, adjLo, adjHi, maxCapabilities, limit } = opts;
  if (projectFacets.length === 0) return [];

  const caps = await db
    .select()
    .from(schema.catalogueCapabilities)
    .where(isNotNull(schema.catalogueCapabilities.embedding));

  const adj: Array<{ label: string; nearest: string; cos: number }> = [];
  for (const c of caps) {
    if (ownedCapabilities.has(c.label.toLowerCase())) continue;
    const v = parseStoredEmbedding(c.embedding);
    if (!v) continue;
    let best = -Infinity;
    let nearest: string | null = null;
    for (const f of projectFacets) {
      const s = cosineSimilarity(v, f.vec);
      if (Number.isFinite(s) && s > best) { best = s; nearest = f.label; }
    }
    if (nearest !== null && best >= adjLo && best <= adjHi) adj.push({ label: c.label, nearest, cos: best });
  }
  adj.sort((a, b) => b.cos - a.cos);
  const top = adj.slice(0, maxCapabilities);
  if (top.length === 0) return [];

  const repos = await db
    .select()
    .from(schema.catalogueRepos)
    .where(isNotNull(schema.catalogueRepos.embedding))
    .orderBy(desc(schema.catalogueRepos.stars))
    .limit(SCAN_CAP);

  const out: AdjacentMatch[] = [];
  const used = new Set<string>();
  for (const a of top) {
    for (const r of repos) {
      const fn = r.fullName.toLowerCase();
      if (excludeFullNames.has(fn) || used.has(fn)) continue;
      if (r.repoShape === "app") continue;
      let rcaps: string[] = [];
      try { rcaps = r.capabilities ? JSON.parse(r.capabilities) : []; } catch { }
      if (!rcaps.map((x) => x.toLowerCase()).includes(a.label.toLowerCase())) continue;
      let topics: string[] = [];
      try { topics = r.topics ? JSON.parse(r.topics) : []; } catch { }
      used.add(fn);
      out.push({
        fullName: r.fullName, owner: r.owner, name: r.name, description: r.description,
        url: r.url, stars: r.stars, language: r.primaryLanguage, license: r.license,
        topics, repoShape: r.repoShape, cosine: a.cos, matchedFacet: null, matchedRepo: null,
        ageDays: r.createdAt ? Math.floor((Date.now() - r.createdAt.getTime()) / 86_400_000) : null,
        rising: false,
        adjacentTo: a.nearest, adjacentCapability: a.label,
      });
      break;
    }
    if (out.length >= limit) break;
  }
  return out;
}
