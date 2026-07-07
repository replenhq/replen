import { createHash } from "node:crypto";

const MODEL = "text-embedding-3-small";
const DIMS = 1536;
const ENDPOINT = "https://api.openai.com/v1/embeddings";
const TIMEOUT_MS = 30_000;
const MAX_INPUT_LENGTH = 8000;

type EmbedHealth = { ok: boolean; at: string; status: number | null; quotaExhausted: boolean; message: string };
let lastEmbedFailure: EmbedHealth | null = null;
let lastEmbedSuccessAt: string | null = null;
export function getEmbeddingHealth(): { ok: boolean; lastSuccessAt: string | null; lastFailure: EmbedHealth | null } {
  return { ok: lastEmbedFailure === null, lastSuccessAt: lastEmbedSuccessAt, lastFailure: lastEmbedFailure };
}
function noteEmbedSuccess(): void { lastEmbedFailure = null; lastEmbedSuccessAt = new Date().toISOString(); }
function noteEmbedFailure(status: number | null, body: string): void {
  const quota = status === 429 || /insufficient_quota|exceeded your current quota|billing/i.test(body);
  lastEmbedFailure = {
    ok: false, at: new Date().toISOString(), status, quotaExhausted: quota,
    message: quota
      ? "OpenAI embedding key is OUT OF QUOTA — top up billing at platform.openai.com. New candidates/facets/catalogue entries are NOT being embedded; matching runs on stale vectors only."
      : `embedding request failed (status ${status ?? "network"}): ${body.slice(0, 160)}`,
  };
  if (quota) console.error(`[embeddings] QUOTA EXHAUSTED — ${lastEmbedFailure.message}`);
}

export type EmbeddingResult = {
  vector: number[];
  contentHash: string;
  model: string;
  generatedAt: Date;
};

export async function embed(text: string): Promise<EmbeddingResult | null> {
  const apiKey = process.env.OPENAI_API_KEY ?? process.env.OPENAI_EMBEDDING_KEY;
  if (!apiKey) {
    console.warn("[embeddings] OPENAI_API_KEY not set; embedding skipped");
    return null;
  }
  const trimmed = truncateToLimit(text);
  if (!trimmed) return null;

  const contentHash = sha256(trimmed);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: MODEL, input: trimmed }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(`[embeddings] HTTP ${res.status}: ${body.slice(0, 200)}`);
      noteEmbedFailure(res.status, body);
      return null;
    }
    const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
    const vector = json.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length !== DIMS) {
      console.warn(`[embeddings] unexpected response shape; length=${vector?.length}`);
      return null;
    }
    noteEmbedSuccess();
    return { vector, contentHash, model: MODEL, generatedAt: new Date() };
  } catch (e) {
    console.warn(`[embeddings] request failed:`, (e as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function embedBatch(texts: string[]): Promise<Array<EmbeddingResult | null>> {
  if (texts.length === 0) return [];
  const apiKey = process.env.OPENAI_API_KEY ?? process.env.OPENAI_EMBEDDING_KEY;
  if (!apiKey) {
    console.warn("[embeddings] OPENAI_API_KEY not set; batch embedding skipped");
    return texts.map(() => null);
  }
  const trimmed = texts.map(truncateToLimit);
  const hashes = trimmed.map((t) => (t ? sha256(t) : ""));
  const safeInputs = trimmed.map((t) => t || "_");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: MODEL, input: safeInputs }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(`[embeddings] batch HTTP ${res.status}: ${body.slice(0, 200)}`);
      noteEmbedFailure(res.status, body);
      return texts.map(() => null);
    }
    const json = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> };
    const data = json.data ?? [];
    const out: Array<EmbeddingResult | null> = trimmed.map(() => null);
    const now = new Date();
    for (const item of data) {
      const idx = typeof item.index === "number" ? item.index : -1;
      if (idx < 0 || idx >= out.length) continue;
      if (!trimmed[idx]) continue;
      const v = item.embedding;
      if (!Array.isArray(v) || v.length !== DIMS) continue;
      out[idx] = { vector: v, contentHash: hashes[idx], model: MODEL, generatedAt: now };
    }
    if (data.length > 0) noteEmbedSuccess();
    return out;
  } catch (e) {
    console.warn(`[embeddings] batch request failed:`, (e as Error).message);
    return texts.map(() => null);
  } finally {
    clearTimeout(timer);
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return NaN;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export function topKmean(xs: number[], k: number): number {
  if (!xs.length) return -Infinity;
  const top = [...xs].sort((a, b) => b - a).slice(0, Math.max(1, k));
  return top.reduce((a, b) => a + b, 0) / top.length;
}

export function normalizeVec(v: number[]): number[] {
  let mag = 0;
  for (let i = 0; i < v.length; i++) mag += v[i] * v[i];
  mag = Math.sqrt(mag);
  if (!Number.isFinite(mag) || mag === 0) return v;
  return v.map((x) => x / mag);
}

function encodeF32(vector: number[]): string {
  const dv = new DataView(new ArrayBuffer(vector.length * 4));
  for (let i = 0; i < vector.length; i++) dv.setFloat32(i * 4, vector[i], true);
  return Buffer.from(dv.buffer).toString("base64");
}
function decodeF32(b64: string): number[] | null {
  const buf = Buffer.from(b64, "base64");
  if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = buf.byteLength / 4;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

export function parseStoredEmbedding(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  if (raw.charCodeAt(0) === 0x5b ) {
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr) || arr.length !== DIMS) return null;
      if (!arr.every((n) => typeof n === "number")) return null;
      return arr;
    } catch {
      return null;
    }
  }
  try {
    const v = decodeF32(raw);
    return v && v.length === DIMS ? v : null;
  } catch {
    return null;
  }
}

export function serialiseEmbedding(vector: number[]): string {
  return encodeF32(vector);
}

export function candidateEmbeddingText(input: {
  title?: string | null;
  description?: string | null;
  topics?: string[] | null;
  repoShape?: string | null;
  primaryLanguage?: string | null;
  readmeHead?: string | null;
  capabilitySummary?: string | null;
}): string {
  const parts: string[] = [];
  if (input.title) parts.push(input.title.trim());
  if (input.capabilitySummary) parts.push(input.capabilitySummary.trim());
  if (input.description) parts.push(input.description.trim());
  if (input.topics && input.topics.length > 0) {
    parts.push(`Topics: ${input.topics.join(", ")}`);
  }
  if (input.primaryLanguage) parts.push(`Language: ${input.primaryLanguage}`);
  if (input.readmeHead) parts.push(input.readmeHead);
  if (input.repoShape) parts.push(`Kind: ${input.repoShape}`);
  return parts.join(". ");
}

export function cleanReadmeHead(md: string | null | undefined, maxChars = 1500): string | null {
  if (!md) return null;
  const text = md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/[*_`>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length < 40) return null;
  return text.slice(0, maxChars);
}

export function projectEmbeddingText(input: {
  name?: string | null;
  oneLiner?: string | null;
  niche?: string | null;
  outcomeGoals?: string[] | null;
  tags?: string[] | null;
  primaryLanguage?: string | null;
}): string {
  const parts: string[] = [];
  if (input.name) parts.push(`Project: ${input.name.trim()}`);
  if (input.oneLiner) parts.push(input.oneLiner.trim());
  if (input.niche) parts.push(`Domain: ${input.niche.trim()}`);
  if (input.outcomeGoals && input.outcomeGoals.length > 0) {
    parts.push(`Outcome goals: ${input.outcomeGoals.join("; ")}`);
  }
  if (input.tags && input.tags.length > 0) {
    parts.push(`Domain & capability context: ${input.tags.join(", ")}`);
  }
  if (input.primaryLanguage) parts.push(`Primary language: ${input.primaryLanguage}`);
  return parts.join(". ");
}

export type FacetEmbedding = { label: string; vec: number[]; repo?: string; modality?: import("../projects/modality").Modality[]; provenance?: import("../projects/modality").Provenance; paths?: string[] };
export type StoredFacetEmbeddings = { hash: string; facets: FacetEmbedding[]; codeHash?: string };

const GENERIC_FACETS = new Set([
  "api", "apis", "web", "webapp", "app", "application", "ui", "ux", "frontend",
  "front-end", "backend", "back-end", "fullstack", "full-stack", "database",
  "data", "cli", "tooling", "testing", "logging", "auth", "authentication",
  "devops", "ci/cd", "infrastructure", "deployment", "monitoring", "analytics",
]);

export function selectFacetLabels(labels: Array<string | null | undefined>, cap = 40): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of labels) {
    if (typeof raw !== "string") continue;
    const label = raw.trim();
    const key = label.toLowerCase();
    if (label.length < 4) continue;
    if (GENERIC_FACETS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= cap) break;
  }
  return out;
}

export function facetEmbeddingText(label: string, descriptor?: string | null, domainContext?: string | null, mechanism?: string | null): string {
  const d = descriptor?.trim();
  const dom = domainContext?.trim();
  const mech = mechanism?.trim();
  const base = d ? `Capability: ${label.trim()} — ${d}` : `Capability: ${label.trim()}`;
  const withMech = mech ? `${base}. Approach: ${mech}` : base;
  const text = dom ? `${withMech} (project domain: ${dom})` : withMech;
  return text.slice(0, 7000);
}

const STACK_DOMAIN_TOKENS = new Set([
  "python", "typescript", "javascript", "js", "ts", "node", "nodejs", "node.js",
  "fastapi", "flask", "django", "next", "nextjs", "next.js", "react", "vue",
  "svelte", "angular", "express", "nestjs", "rails", "go", "golang", "rust",
  "java", "kotlin", "swift", "php", "laravel", "spring",
  "postgres", "postgresql", "sqlite", "mysql", "redis", "mongodb", "libsql",
  "openai", "anthropic", "deepseek", "llm", "firebase", "supabase",
  "aws", "gcp", "azure", "docker", "kubernetes", "k8s", "vercel", "cloudflare",
  "tailwind", "tailwindcss", "drizzle", "prisma", "sqlalchemy", "graphql",
  "rest", "api", "html", "css", "sass", "webpack", "vite", "esbuild",
]);
export function isStackToken(t: string): boolean { return STACK_DOMAIN_TOKENS.has(t.trim().toLowerCase()); }

function firstClause(s: string): string {
  const t = s.trim().replace(/\s+/g, " ");
  const dot = t.indexOf(". ");
  return (dot > 20 ? t.slice(0, dot) : t).slice(0, 160);
}

const FACET_DOMAIN_TERMS = Math.max(0, parseInt(process.env.REPLEN_FACET_DOMAIN_TERMS ?? "6", 10));
export function projectDomainContext(input: {
  purpose?: string | null;
  keyCapabilities?: string[] | null;
  tags?: string[] | null;
}): string | null {
  if (FACET_DOMAIN_TERMS === 0) return null;
  const parts: string[] = [];
  const purpose = input.purpose?.trim();
  if (purpose) parts.push(firstClause(purpose));
  const domainTags = (input.tags ?? [])
    .map((t) => (typeof t === "string" ? t.trim() : ""))
    .filter((t) => t.length > 0 && !isStackToken(t));
  parts.push(...domainTags.slice(0, 10));
  if (parts.length === 0) {
    parts.push(...(input.keyCapabilities ?? []).map((k) => k?.trim()).filter((k): k is string => !!k).slice(0, 6));
  }
  if (parts.length === 0) return null;
  const seen = new Set<string>();
  const deduped = parts.filter((p) => { const k = p.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  return deduped.join("; ").slice(0, 280);
}

export function serialiseFacetEmbeddings(v: StoredFacetEmbeddings): string {
  return JSON.stringify(v);
}

export function parseFacetCodeHash(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<StoredFacetEmbeddings>;
    return typeof o?.codeHash === "string" ? o.codeHash : null;
  } catch {
    return null;
  }
}

export function parseStoredFacetEmbeddings(raw: string | null | undefined): FacetEmbedding[] {
  if (!raw) return [];
  try {
    const o = JSON.parse(raw) as Partial<StoredFacetEmbeddings>;
    if (!o || !Array.isArray(o.facets)) return [];
    return o.facets.filter(
      (f): f is FacetEmbedding =>
        !!f &&
        typeof f.label === "string" &&
        Array.isArray(f.vec) &&
        f.vec.length === DIMS &&
        f.vec.every((n) => typeof n === "number"),
    );
  } catch {
    return [];
  }
}

export const FACET_SCHEME_VERSION = "7";
export function facetSetHash(labels: string[]): string {
  return sha256(`${FACET_SCHEME_VERSION}:${labels.map((l) => l.toLowerCase()).join("|")}`);
}

function truncateToLimit(text: string): string {
  if (!text) return "";
  if (text.length <= MAX_INPUT_LENGTH) return text;
  return text.slice(0, MAX_INPUT_LENGTH);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
