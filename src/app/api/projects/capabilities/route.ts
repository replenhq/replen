import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, eq, sql } from "drizzle-orm";
import { authenticate, corsHeaders } from "../../mcp/_auth";
import { allowAction, WRITE_LIMIT, WRITE_WINDOW_MS } from "@/lib/rate-limit";
import { capabilitiesFromDeps, mergeCapabilityTags } from "@/projects/capabilities";
import { parseTechSummaryDeps } from "@/fetchers/stack-watch/registry";
import { facetInputsFor, embedFacets } from "@/projects/facets";
import { buildUserGraph } from "@/graph/build";
import { serialiseFacetEmbeddings } from "@/lib/embeddings";
import { PROMPT_VERSION, GROUNDING_SCHEMA_VERSION, reconcileCapabilities, summaryIsGrounded, type ProjectSummary, type VaultConcept } from "@/projects/summarize";
import { coerceModalities, coerceMaturity, inferCapabilityModality, type CapabilitySpec } from "@/projects/modality";

const CODE_FILE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|c|cc|cpp|cxx|h|hpp|cs|php|kt|kts|swift|scala|sql|sh|vue|svelte|json|ya?ml|toml)$/i;
function looksLikeCodeUnit(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  if (t.includes("/") || t.includes("\\")) return true;
  if (t.includes("::") || t.includes("#")) return true;
  if (CODE_FILE_EXT.test(t)) return true;
  return false;
}
const VAULT_REL = new Set(["relates", "refines", "depends", "same-as", "contrast"]);
const normConceptKey = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

type Body = { repo?: string; repoId?: number; capabilities?: unknown; report?: unknown; purpose?: unknown; goals?: unknown; mode?: unknown; concepts?: unknown; head?: unknown; codeHash?: unknown };

const MAX_REPORT_CHARS = 24_000;

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  if (!allowAction(`capabilities:${auth.userId}`, WRITE_LIMIT, WRITE_WINDOW_MS)) {
    return NextResponse.json({ error: "rate limit exceeded, slow down" }, { status: 429, headers: corsHeaders });
  }

  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }
  if (!Array.isArray(body.capabilities)) {
    return NextResponse.json({ error: "capabilities must be an array (of strings, or {tag, descriptor, modality} objects)" }, { status: 400, headers: corsHeaders });
  }
  const agentSpecs: CapabilitySpec[] = [];
  const agentTags: string[] = [];
  for (const c of body.capabilities) {
    if (typeof c === "string") {
      const tag = c.trim().slice(0, 100);
      if (tag && !looksLikeCodeUnit(tag)) { agentTags.push(tag); agentSpecs.push({ tag, descriptor: "", modality: inferCapabilityModality(tag), provenance: "grounded" }); }
    } else if (c && typeof c === "object" && typeof (c as Record<string, unknown>).tag === "string") {
      const cc = c as Record<string, unknown>;
      const tag = (cc.tag as string).trim().slice(0, 100);
      if (!tag || looksLikeCodeUnit(tag)) continue;
      const descriptor = typeof cc.descriptor === "string" ? cc.descriptor.trim().slice(0, 500) : "";
      const modality = coerceModalities(cc.modality);
      const paths = Array.isArray(cc.paths)
        ? (cc.paths as unknown[])
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^\/+/, "").slice(0, 200))
            .filter(Boolean)
            .slice(0, 5)
        : undefined;
      const mechanism = typeof cc.mechanism === "string" && cc.mechanism.trim() ? cc.mechanism.trim().slice(0, 500) : undefined;
      const maturity = coerceMaturity(cc.maturity) ?? undefined;
      agentTags.push(tag);
      agentSpecs.push({ tag, descriptor, modality: modality.length ? modality : inferCapabilityModality(tag, descriptor), provenance: "grounded", paths: paths?.length ? paths : undefined, mechanism, maturity });
    }
  }

  let project: typeof schema.projectProfiles.$inferSelect | null = null;
  if (typeof body.repoId === "number") {
    project = await db.select().from(schema.projectProfiles)
      .where(and(eq(schema.projectProfiles.id, body.repoId), eq(schema.projectProfiles.userId, auth.userId))).get() ?? null;
  } else if (typeof body.repo === "string" && /^[^/]+\/[^/]+$/.test(body.repo)) {
    const repoFilter = body.repo.trim().toLowerCase();
    project = await db.select().from(schema.projectProfiles)
      .where(and(eq(schema.projectProfiles.userId, auth.userId), sql`LOWER(${schema.projectProfiles.githubFullName}) = ${repoFilter}`)).get() ?? null;
    if (!project) {
      const namePart = repoFilter.slice(repoFilter.indexOf("/") + 1);
      const byName = await db.select().from(schema.projectProfiles)
        .where(and(eq(schema.projectProfiles.userId, auth.userId),
          sql`LOWER(substr(${schema.projectProfiles.githubFullName}, instr(${schema.projectProfiles.githubFullName}, '/') + 1)) = ${namePart}`));
      byName.sort((a, b) =>
        (Number(!!(b.active && b.included)) - Number(!!(a.active && a.included))) ||
        ((b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0)));
      project = byName[0] ?? null;
    }
  } else {
    return NextResponse.json({ error: "must specify repo ('owner/name') or repoId" }, { status: 400, headers: corsHeaders });
  }
  if (!project) {
    return NextResponse.json(
      { error: "project not found — register it first (npx replen sync-projects, or add it on /projects)" },
      { status: 404, headers: corsHeaders },
    );
  }

  const mode = body.mode === "merge" ? "merge" : "replace";
  if (mode === "replace" && agentSpecs.length === 0 && summaryIsGrounded(project.summaryJson)) {
    return NextResponse.json(
      { error: "replace with no capabilities would wipe this project's grounded profile — send the capabilities, or use mode='merge'" },
      { status: 400, headers: corsHeaders },
    );
  }
  let baseTags = agentTags;
  let baseSpecs = agentSpecs;
  if (mode === "merge") {
    let prev: ProjectSummary | null = null;
    try { prev = project.summaryJson ? (JSON.parse(project.summaryJson) as ProjectSummary) : null; } catch { prev = null; }
    const prevTags = Array.isArray(prev?.capabilityTags) ? prev!.capabilityTags.filter((t): t is string => typeof t === "string") : [];
    const prevSpecs = Array.isArray(prev?.capabilities) ? (prev!.capabilities as CapabilitySpec[]) : [];
    const normTag = (t: string) => t.trim().toLowerCase();
    const byTag = new Map<string, CapabilitySpec>();
    for (const s of prevSpecs) if (s?.tag) byTag.set(normTag(s.tag), { ...s });
    for (const s of agentSpecs) {
      const k = normTag(s.tag); const ex = byTag.get(k);
      if (!ex) { byTag.set(k, s); continue; }
      const paths = Array.from(new Set([...(ex.paths ?? []), ...(s.paths ?? [])])).slice(0, 5);
      byTag.set(k, {
        tag: ex.tag,
        descriptor: ex.descriptor || s.descriptor,
        modality: ex.modality?.length ? ex.modality : s.modality,
        provenance: "grounded",
        paths: paths.length ? paths : undefined,
        mechanism: ex.mechanism || s.mechanism,
        maturity: ex.maturity ?? s.maturity,
      });
    }
    baseSpecs = [...byTag.values()];
    baseTags = Array.from(new Set([...prevTags, ...agentTags]));
  }

  const GROUNDED_CAP_LIMIT = 40;
  const merged = mergeCapabilityTags(baseTags, capabilitiesFromDeps(parseTechSummaryDeps(project.techSummary)), GROUNDED_CAP_LIMIT);
  if (merged.length === 0) {
    return NextResponse.json({ error: "no usable capabilities after cleaning" }, { status: 400, headers: corsHeaders });
  }
  const mergedSpecs = reconcileCapabilities(merged, baseSpecs);

  let summary: ProjectSummary | null = null;
  if (project.summaryJson) {
    try { summary = JSON.parse(project.summaryJson) as ProjectSummary; } catch { summary = null; }
  }
  if (!summary) {
    summary = {
      purpose: "", keyCapabilities: [], capabilityTags: [], capabilities: [], currentTech: {},
      outcomeGoals: [], crossRepoDependencies: [],
      languageSignals: { hardConstraints: [], detected: [] },
      generatedAt: new Date().toISOString(), sourceFiles: [], llmModel: "in-session", promptVersion: PROMPT_VERSION,
    };
  }
  summary.capabilityTags = merged;
  summary.capabilities = mergedSpecs;
  if (typeof body.purpose === "string" && body.purpose.trim()) {
    summary.purpose = body.purpose.trim().slice(0, 600);
  }
  if (Array.isArray(body.goals)) {
    summary.outcomeGoals = body.goals
      .filter((g): g is string => typeof g === "string" && !!g.trim())
      .slice(0, 8)
      .map((g) => ({ statement: g.trim().slice(0, 200), source: "user" as const, confidence: "high" as const }));
  }

  if (Array.isArray(body.concepts)) {
    const parsedConcepts: VaultConcept[] = [];
    const seen = new Set<string>();
    for (const c of (body.concepts as unknown[]).slice(0, 60)) {
      if (!c || typeof c !== "object") continue;
      const cc = c as Record<string, unknown>;
      const title = typeof cc.title === "string" ? cc.title.trim().slice(0, 120) : "";
      if (!title || looksLikeCodeUnit(title)) continue;
      const key = normConceptKey(title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const grounds = Array.isArray(cc.grounds)
        ? (cc.grounds as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).slice(0, 12)
        : undefined;
      const links = Array.isArray(cc.links)
        ? (cc.links as unknown[])
            .map((l) => (l && typeof l === "object" ? (l as Record<string, unknown>) : null))
            .filter((l): l is Record<string, unknown> => !!l && typeof l.to === "string")
            .map((l) => {
              const to = (l.to as string).trim().slice(0, 120);
              const rel = typeof l.rel === "string" && VAULT_REL.has(l.rel) ? (l.rel as NonNullable<VaultConcept["links"]>[number]["rel"]) : undefined;
              return { to, rel };
            })
            .filter((l) => l.to && !looksLikeCodeUnit(l.to))
            .slice(0, 20)
        : undefined;
      parsedConcepts.push({ title, grounds: grounds?.length ? grounds : undefined, links: links?.length ? links : undefined });
    }
    if (body.mode === "merge" && Array.isArray(summary.vaultConcepts)) {
      const byTitle = new Map<string, VaultConcept>();
      for (const v of summary.vaultConcepts) byTitle.set(normConceptKey(v.title), v);
      for (const v of parsedConcepts) byTitle.set(normConceptKey(v.title), v);
      summary.vaultConcepts = [...byTitle.values()];
    } else {
      summary.vaultConcepts = parsedConcepts;
    }
  }

  const agentReport = typeof body.report === "string" && body.report.trim()
    ? body.report.trim().slice(0, MAX_REPORT_CHARS)
    : project.agentReport;

  const groundHead = typeof body.head === "string" && /^[0-9a-f]{7,64}$/i.test(body.head.trim()) ? body.head.trim().toLowerCase() : undefined;
  const groundCodeHash = typeof body.codeHash === "string" && body.codeHash.trim() ? body.codeHash.trim().slice(0, 128) : undefined;
  summary.grounding = {
    ...(groundHead ? { sha: groundHead } : {}),
    ...(groundCodeHash ? { codeHash: groundCodeHash } : {}),
    schemaVersion: GROUNDING_SCHEMA_VERSION,
    at: new Date().toISOString(),
  };

  let domainTags: string[] = [];
  if (project.tags) {
    try { const a = JSON.parse(project.tags); if (Array.isArray(a)) domainTags = a.filter((t): t is string => typeof t === "string"); } catch { }
  }
  const { hash, inputs } = facetInputsFor({ capabilities: mergedSpecs, capabilityTags: merged, keyCapabilities: summary?.keyCapabilities, readmeMd: project.readmeMd, claudeMd: project.claudeMd, projectName: project.name ?? project.slug, projectSlug: project.slug, purpose: summary?.purpose, domainTags });
  const facets = inputs.length > 0 ? await embedFacets(inputs) : [];

  await db.update(schema.projectProfiles).set({
    summaryJson: JSON.stringify(summary),
    summaryHash: project.profileHash,
    summaryGeneratedAt: new Date(),
    summaryPromptVersion: PROMPT_VERSION,
    agentReport,
    facetEmbeddings: facets.length > 0 ? serialiseFacetEmbeddings({ hash, facets }) : project.facetEmbeddings,
    updatedAt: new Date(),
  }).where(eq(schema.projectProfiles.id, project.id));

  void buildUserGraph(auth.userId, { force: true }).catch((e) =>
    console.warn(`[capabilities] graph rebuild after grounding failed (user=${auth.userId}):`, e),
  );

  return NextResponse.json(
    { ok: true, project: project.slug, capabilities: merged, facetsBuilt: facets.length },
    { headers: corsHeaders },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
