import { db, schema } from "../db/client";
import { desc, isNotNull } from "drizzle-orm";
import { cosineSimilarity, topKmean, parseStoredEmbedding, type FacetEmbedding } from "../lib/embeddings";
import { KEEP_KINDS, RISING_KINDS, type RepoKind } from "./classify";
import { modalitiesDisjoint, coerceModalities, type Modality, type Provenance } from "../projects/modality";

const PROVENANCE_ADJ: Record<Provenance, number> = { grounded: 0.03, extracted: 0.015, inferred: 0, ambiguous: -0.05 };
const provenanceAdj = (p: Provenance | undefined): number => (p ? PROVENANCE_ADJ[p] : 0);

function repoModality(raw: string | null): Modality[] {
  if (!raw) return [];
  try { return coerceModalities(JSON.parse(raw)); } catch { return []; }
}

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
  rankCosine?: number;
  rankPenalty?: number;
  matchedFacet: string | null;
  matchedProvenance: Provenance | null;
  matchedRepo: string | null;
  ageDays: number | null;
  rising: boolean;
  tasteAdj?: number;
  vec?: number[];
};

const PLATFORM_LOCKED = new Set(["java", "kotlin", "swift", "objective-c", "objective-c++", "dart", "c#", "scala", "groovy"]);
const JS_FAMILY = new Set(["javascript", "typescript", "coffeescript"]);
const CROSS_LANG_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_CROSSLANG_PENALTY ?? "0.06"));

const COVERED_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_COVERED_PENALTY ?? "0.10"));
const SEMANTIC_FLOOR_PREMIUM = Math.max(0, parseFloat(process.env.REPLEN_SEMANTIC_FLOOR_PREMIUM ?? "0.03"));
const normLabel = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

const COMMODITY_RE = /\b(css|tailwind|scss|sass|less|postcss|css-?in-?js|styled-?components?|stylesheet|styling|theming|themes?|design-?systems?|ui-?kit|ui-?components?|ui-?library|component-?librar(?:y|ies)|headless-?ui|chart|charts|charting|dataviz|data-?visualization|d3|echarts|plotly|graphing|icons?|iconsets?|fonts?|typography|animations?|transitions?|carousel|sliders?|modals?|dialog|tooltips?|popovers?|dropdowns?|datepickers?|date-?pickers?|forms?|form-?validation|state-?management|redux|mobx|zustand|recoil|routing|routers?|bundlers?|webpack|vite|rollup|esbuild|parcel|eslint|prettier|formatters?|linters?|boilerplate|starter-?kits?|scaffold(?:ing)?|markdown-?render(?:er)?|syntax-?highlight(?:ing)?|wysiwyg|rich-?text-?editors?|layout|grid-?system|flexbox|dark-?mode|toasts?|notification-?ui|spinners?|loaders?|skeleton-?ui|datagrids?|data-?grids?|pagination|breadcrumbs?|navbar|sidebar-?ui|avatars?)\b/i;
const COMMODITY_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_COMMODITY_PENALTY ?? "0.18"));
function isCommodityText(s: string | null | undefined): boolean {
  return !!s && COMMODITY_RE.test(s);
}
function commodityPenalty(name: string, description: string | null, topics: string[]): number {
  if (isCommodityText(name) || isCommodityText(description) || topics.some(isCommodityText)) return COMMODITY_PENALTY;
  return 0;
}

const INFRA_FACET = /\b(postgres(?:ql)?|mysql|mariadb|sqlite|mongo(?:db)?|redis|dynamodb|cassandra|cockroach(?:db)?|databases?|migrations?|orm|prisma|drizzle|sequelize|typeorm|knex|mongoose|authentication|auth|authorization|oauth2?|openid|jwt|sessions?|logging|logger|observability|telemetry|caching?|message\s?queues?|queues?|kafka|rabbitmq|celery|bullmq|pub.?sub|docker|kubernetes|k8s|helm|terraform|ansible|pulumi|ci.?cd|rest\s?apis?|graphql|websockets?|grpc|crons?|schedulers?|smtp|object\s?storage|rate.?limit(?:ing)?|dotenv|next\.?js|nuxt|remix|express|fastify|fastapi|nestjs|django|flask|rails|laravel|spring\s?boot|react|vue|svelte|angular)\b/i;
const INFRA_PENALTY = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_INFRA_PENALTY ?? "0.10"));
const isInfraFacet = (label: string | null) => !!label && INFRA_FACET.test(label);

const MAX_PER_FACET = Math.max(1, parseInt(process.env.REPLEN_CATALOGUE_MAX_PER_FACET ?? "2", 10) || 2);
const FACET_AGG = process.env.REPLEN_FACET_AGG ?? "max";
const FACET_AGG_K = Math.max(1, parseInt(process.env.REPLEN_FACET_AGG_K ?? "3", 10) || 3);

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
  coveredFacets: Set<string>;
  limit: number;
  tasteVec?: number[] | null;
  facetBaseline?: Map<string, number>;
}): Promise<CatalogueMatch[]> {
  const { projectEmbedding, projectFacets, minCosine, competitorCentroid, facetLead, excludeFullNames, projectLanguages, knownDeps, coveredFacets, limit, tasteVec, facetBaseline } = opts;
  const TASTE_W = Math.max(0, parseFloat(process.env.REPLEN_TASTE_BOOST ?? "0.05"));
  const FACET_CAL_MARGIN = Math.max(0, parseFloat(process.env.REPLEN_FACET_CAL_MARGIN ?? "0.04"));
  const FACET_IDF_WEIGHT = Math.max(0, parseFloat(process.env.REPLEN_FACET_IDF_WEIGHT ?? "0.06"));
  const idfPen = (label: string | null): number => {
    if (!label || !facetBaseline) return 0;
    const b = facetBaseline.get(label);
    return b === undefined ? 0 : FACET_IDF_WEIGHT * b;
  };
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

    const repoMod = repoModality(r.modality);
    let bestFacet = -Infinity;
    let bestFacetLabel: string | null = null;
    let bestFacetRepo: string | undefined;
    let bestFacetProvenance: Provenance | undefined;
    const catFacetCos: number[] = [];
    for (const f of projectFacets) {
      if (modalitiesDisjoint(f.modality, repoMod)) continue;
      const s = cosineSimilarity(f.vec, emb);
      if (Number.isFinite(s)) catFacetCos.push(s);
      if (Number.isFinite(s) && s > bestFacet) { bestFacet = s; bestFacetLabel = f.label; bestFacetRepo = f.repo; bestFacetProvenance = f.provenance; }
    }

    const cosine = Math.max(cVal, bestFacet);
    const aggBestFacet = FACET_AGG === "topk-mean" && catFacetCos.length ? topKmean(catFacetCos, FACET_AGG_K) : bestFacet;
    const rankCosine = Math.max(cVal, aggBestFacet);
    const langPen = languagePenalty(projectLanguages, r.primaryLanguage);
    if (langPen === Infinity) continue;

    const facetLed = bestFacetLabel !== null && Number.isFinite(bestFacet) && bestFacet >= cVal;
    const matchedFacet = facetLed ? bestFacetLabel : null;

    if (matchedFacet) {
      const nf = normLabel(matchedFacet);
      if (nf && (nf === normLabel(r.name) || nf === normLabel(r.owner))) continue;
    }

    let topics: string[] = [];
    try { topics = r.topics ? JSON.parse(r.topics) : []; } catch { }

    const commodityPen = commodityPenalty(r.name, r.description, topics);
    const coveredPen = matchedFacet && isCommodityText(matchedFacet) && coveredFacets.has(normLabel(matchedFacet)) ? COVERED_PENALTY : 0;
    const infraPen = isInfraFacet(matchedFacet) ? INFRA_PENALTY : 0;
    const matchedProvenance = facetLed ? (bestFacetProvenance ?? null) : null;
    if (matchedFacet !== null && facetBaseline) {
      const base = facetBaseline.get(matchedFacet);
      if (base !== undefined && cosine < base + FACET_CAL_MARGIN) continue;
    }
    const effective = cosine - langPen - commodityPen - coveredPen - infraPen - idfPen(matchedFacet) + provenanceAdj(matchedProvenance ?? undefined);
    const floor = facetLed ? minCosine : minCosine + SEMANTIC_FLOOR_PREMIUM;
    if (!Number.isFinite(effective) || effective < floor) continue;

    const facetLeads = Number.isFinite(bestFacet) && bestFacet >= cVal + facetLead;
    if (r.repoShape === "app" && Number.isFinite(centroidCos) && centroidCos >= competitorCentroid && !facetLeads) continue;

    const kind = (r.kind ?? "unknown") as RepoKind;
    if (r.kind && !KEEP_KINDS.has(kind)) continue;

    const matchedRepo = facetLed ? (bestFacetRepo ?? null) : null;

    const ageDays = r.createdAt ? Math.floor((Date.now() - r.createdAt.getTime()) / 86_400_000) : null;
    const recencyEligible = RISING_KINDS.has(kind);
    let tasteAdj = 0;
    if (tasteVec) {
      const t = cosineSimilarity(tasteVec, emb);
      if (Number.isFinite(t)) tasteAdj = Math.max(0, t) * TASTE_W;
    }
    const rankPenalty = langPen + commodityPen + infraPen + idfPen(matchedFacet) - provenanceAdj(matchedProvenance ?? undefined);
    out.push({
      fullName: r.fullName, owner: r.owner, name: r.name, description: r.description,
      url: r.url, stars: r.stars, language: r.primaryLanguage, license: r.license,
      topics, repoShape: r.repoShape, cosine, rankCosine, rankPenalty, matchedFacet, matchedProvenance, matchedRepo,
      ageDays, rising: recencyEligible && ageDays != null && ageDays <= RISING_MONTHS * 30,
      tasteAdj, vec: emb,
    });
  }

  const score = (m: CatalogueMatch) =>
    (m.rankCosine ?? m.cosine)
    + (m.tasteAdj ?? 0)
    + (m.rising ? recencyBoost(m.ageDays) : 0)
    - languagePenalty(projectLanguages, m.language)
    - commodityPenalty(m.name, m.description, m.topics)
    - (m.matchedFacet && isCommodityText(m.matchedFacet) && coveredFacets.has(normLabel(m.matchedFacet)) ? COVERED_PENALTY : 0)
    - (isInfraFacet(m.matchedFacet) ? INFRA_PENALTY : 0)
    - idfPen(m.matchedFacet)
    + provenanceAdj(m.matchedProvenance ?? undefined);
  out.sort((a, b) => score(b) - score(a));

  const perFacet = new Map<string, number>();
  const capped: CatalogueMatch[] = [];
  for (const m of out) {
    const key = m.matchedFacet ? normLabel(m.matchedFacet) : `__centroid__${capped.length}`;
    const n = perFacet.get(key) ?? 0;
    if (n >= MAX_PER_FACET) continue;
    perFacet.set(key, n + 1);
    capped.push(m);
    if (capped.length >= limit) break;
  }
  return capped;
}

export type AdjacentMatch = CatalogueMatch & {
  adjacentTo: string;
  adjacentCapability: string;
};

export async function adjacentMatches(opts: {
  projectFacets: FacetEmbedding[];
  ownedCapabilities: Set<string>;
  projectLanguages: Set<string>;
  excludeFullNames: Set<string>;
  adjLo: number;
  adjHi: number;
  maxCapabilities: number;
  competitorCentroid: number;
  limit: number;
}): Promise<AdjacentMatch[]> {
  const { projectFacets, ownedCapabilities, projectLanguages, excludeFullNames, adjLo, adjHi, maxCapabilities, limit } = opts;
  if (projectFacets.length === 0) return [];

  const caps = await db
    .select()
    .from(schema.catalogueCapabilities)
    .where(isNotNull(schema.catalogueCapabilities.embedding));

  const adj: Array<{ label: string; nearest: string; cos: number }> = [];
  for (const c of caps) {
    if (ownedCapabilities.has(c.label.toLowerCase())) continue;
    if (isCommodityText(c.label)) continue;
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

  const facetVecByLabel = new Map<string, number[]>();
  for (const f of projectFacets) facetVecByLabel.set(f.label.toLowerCase(), f.vec);

  const out: AdjacentMatch[] = [];
  const used = new Set<string>();
  for (const a of top) {
    const probeVec = facetVecByLabel.get(a.nearest.toLowerCase()) ?? null;
    let bestRepo: typeof repos[number] | null = null;
    let bestFit = -Infinity;
    for (const r of repos) {
      const fn = r.fullName.toLowerCase();
      if (excludeFullNames.has(fn) || used.has(fn)) continue;
      if (r.repoShape === "app") continue;
      if (languagePenalty(projectLanguages, r.primaryLanguage) === Infinity) continue;
      let rcaps: string[] = [];
      try { rcaps = r.capabilities ? JSON.parse(r.capabilities) : []; } catch { }
      if (!rcaps.map((x) => x.toLowerCase()).includes(a.label.toLowerCase())) continue;
      let topics: string[] = [];
      try { topics = r.topics ? JSON.parse(r.topics) : []; } catch { }
      if (commodityPenalty(r.name, r.description, topics) > 0) continue;
      const rv = probeVec ? parseStoredEmbedding(r.embedding) : null;
      const fit = rv && probeVec ? cosineSimilarity(rv, probeVec) : 0;
      if (fit > bestFit) { bestFit = fit; bestRepo = r; }
    }
    if (!bestRepo) continue;
    if (probeVec && bestFit < adjLo) continue;
    const r = bestRepo;
    used.add(r.fullName.toLowerCase());
    let topics: string[] = [];
    try { topics = r.topics ? JSON.parse(r.topics) : []; } catch { }
    out.push({
      fullName: r.fullName, owner: r.owner, name: r.name, description: r.description,
      url: r.url, stars: r.stars, language: r.primaryLanguage, license: r.license,
      topics, repoShape: r.repoShape, cosine: a.cos, matchedFacet: null, matchedProvenance: null, matchedRepo: null,
      ageDays: r.createdAt ? Math.floor((Date.now() - r.createdAt.getTime()) / 86_400_000) : null,
      rising: false,
      adjacentTo: a.nearest, adjacentCapability: a.label,
    });
    if (out.length >= limit) break;
  }
  return out;
}
