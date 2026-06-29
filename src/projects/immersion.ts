import { readFileSync, statSync, realpathSync } from "node:fs";
import { resolve, relative, extname } from "node:path";
import { createHash } from "node:crypto";
import { DEFAULT_CODE_EXTENSIONS } from "../lib/repo-index/walker";
import { chunkFile, detectLanguage } from "../lib/repo-index/chunker";
import { embedBatch, serialiseFacetEmbeddings, parseStoredFacetEmbeddings, type FacetEmbedding } from "../lib/embeddings";
import type { CapabilitySpec, Modality } from "./modality";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const MAX_FILE_BYTES = 1_000_000;
const SECURITY_DENY = [
  ".env", ".pem", ".key", ".p12", ".pfx", ".asc", ".crt", ".pgpass", ".netrc",
  "credentials", "secrets", "secret", "id_rsa", "id_ed25519",
];
const MAX_CODE_FACETS = Math.max(0, parseInt(process.env.REPLEN_IMMERSION_MAX_FACETS ?? "60", 10) || 60);
const MAX_CHUNKS_PER_FILE = Math.max(1, parseInt(process.env.REPLEN_IMMERSION_MAX_CHUNKS_PER_FILE ?? "6", 10) || 6);

export const CODE_FACET_SEP = " :: ";
export function isCodeFacet(f: FacetEmbedding): boolean {
  return typeof f.label === "string" && f.label.includes(CODE_FACET_SEP) && !!f.paths?.length;
}

export function mergeCodeFacets(existingBlob: string | null, newCodeFacets: FacetEmbedding[], codeHash: string): string {
  let descriptorHash = "";
  if (existingBlob) {
    try { descriptorHash = (JSON.parse(existingBlob) as { hash?: string }).hash ?? ""; } catch { }
  }
  const existing = parseStoredFacetEmbeddings(existingBlob);
  const merged = existing.filter((f) => !isCodeFacet(f)).concat(newCodeFacets);
  return serialiseFacetEmbeddings({ hash: descriptorHash, facets: merged, codeHash });
}

export function blobHasCodeFacets(existingBlob: string | null): boolean {
  return parseStoredFacetEmbeddings(existingBlob).some(isCodeFacet);
}

export function parentCapabilityLabel(label: string): string {
  const i = label.indexOf(CODE_FACET_SEP);
  return i >= 0 ? label.slice(0, i).trim() || label : label;
}

function isDenied(rel: string): boolean {
  const segs = rel.toLowerCase().split(/[/\\]/);
  return segs.some((s) => SECURITY_DENY.some((d) => s.includes(d)));
}

function safeResolve(root: string, p: string): string | null {
  const cleaned = p.trim().replace(/^[/\\]+/, "");
  if (!cleaned) return null;
  const abs = resolve(root, cleaned);
  if (abs !== root && !abs.startsWith(root + "/")) return null;
  try {
    const real = realpathSync(abs);
    const realRoot = realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + "/")) return null;
    return abs;
  } catch {
    return null;
  }
}

export type CodeFacetResult = {
  facets: FacetEmbedding[];
  hash: string;
  unchanged: boolean;
  filesRead: number;
  chunksEmbedded: number;
};

export type CodeItem = { tag: string; modality: Modality[]; rel: string; content: string };

export type CodeTarget = { tag: string; modality: Modality[]; rel: string };

function normaliseRel(p: string): string | null {
  const cleaned = p.trim().replace(/^[/\\]+/, "").split("\\").join("/");
  if (!cleaned) return null;
  if (cleaned === ".." || cleaned.startsWith("../") || cleaned.includes("/../") || cleaned.endsWith("/..")) return null;
  if (isDenied(cleaned)) return null;
  if (!DEFAULT_CODE_EXTENSIONS.has(extname(cleaned).toLowerCase())) return null;
  return cleaned;
}

export function groundedFileTargets(specs: CapabilitySpec[]): CodeTarget[] {
  const out: CodeTarget[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    if (!spec.paths?.length) continue;
    for (const p of spec.paths) {
      const rel = normaliseRel(p);
      if (!rel) continue;
      const key = `${spec.tag.toLowerCase()}|${rel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ tag: spec.tag, modality: spec.modality ?? [], rel });
    }
  }
  return out;
}

export async function embedCodeItems(
  items: CodeItem[],
  opts: { priorHash?: string | null } = {},
): Promise<CodeFacetResult> {
  const seen = new Set<string>();
  const clean = items
    .filter((it) => it.content.trim() && normaliseRel(it.rel))
    .map((it) => ({ ...it, rel: normaliseRel(it.rel)!, contentHash: sha256(it.content) }))
    .filter((it) => { const k = `${it.tag.toLowerCase()}|${it.rel}`; if (seen.has(k)) return false; seen.add(k); return true; });

  const hash = clean.length
    ? sha256(JSON.stringify(clean.map((it) => [it.rel, it.contentHash]).sort()))
    : "";
  if (clean.length === 0) return { facets: [], hash, unchanged: false, filesRead: 0, chunksEmbedded: 0 };
  if (opts.priorHash && opts.priorHash === hash) {
    return { facets: [], hash, unchanged: true, filesRead: clean.length, chunksEmbedded: 0 };
  }

  type Pending = { label: string; modality: Modality[]; paths: string[]; text: string };
  const pending: Pending[] = [];
  for (const it of clean) {
    if (pending.length >= MAX_CODE_FACETS) break;
    const lang = detectLanguage(extname(it.rel).toLowerCase());
    const chunks = chunkFile(it.rel, it.content, lang).slice(0, MAX_CHUNKS_PER_FILE);
    for (let i = 0; i < chunks.length; i++) {
      if (pending.length >= MAX_CODE_FACETS) break;
      const suffix = chunks.length > 1 ? `#${i + 1}` : "";
      pending.push({
        label: `${it.tag}${CODE_FACET_SEP}${it.rel}${suffix}`,
        modality: it.modality,
        paths: [it.rel],
        text: `Capability: ${it.tag} — implementation in ${it.rel}\n\n${chunks[i].content}`,
      });
    }
  }

  const vecs = await embedBatch(pending.map((p) => p.text));
  const facets: FacetEmbedding[] = [];
  let chunksEmbedded = 0;
  for (let i = 0; i < pending.length; i++) {
    const v = vecs[i];
    if (!v) continue;
    chunksEmbedded++;
    facets.push({ label: pending[i].label, vec: v.vector, modality: pending[i].modality, provenance: "grounded", paths: pending[i].paths });
  }
  return { facets, hash, unchanged: false, filesRead: clean.length, chunksEmbedded };
}

export async function embedCodeFacets(
  specs: CapabilitySpec[],
  localPath: string,
  opts: { priorHash?: string | null } = {},
): Promise<CodeFacetResult> {
  const root = resolve(localPath);
  const items: CodeItem[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    if (!spec.paths?.length) continue;
    for (const p of spec.paths) {
      const abs = safeResolve(root, p);
      if (!abs) continue;
      const rel = relative(root, abs).split("\\").join("/");
      if (!rel || isDenied(rel)) continue;
      if (!DEFAULT_CODE_EXTENSIONS.has(extname(abs).toLowerCase())) continue;
      const key = `${spec.tag.toLowerCase()}|${rel}`;
      if (seen.has(key)) continue;
      let content: string;
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        content = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      if (!content.trim()) continue;
      seen.add(key);
      items.push({ tag: spec.tag, modality: spec.modality ?? [], rel, content });
    }
  }
  return embedCodeItems(items, opts);
}
