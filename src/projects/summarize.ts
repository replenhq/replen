import { chatCompletion, triageModel } from "../analyzer/llm";
import { capabilitiesFromDeps, mergeCapabilityTags } from "./capabilities";
import { parseTechSummaryDeps } from "../fetchers/stack-watch/registry";
import { coerceModalities, coerceMaturity, inferCapabilityModality, type CapabilitySpec } from "./modality";

export const PROMPT_VERSION = "7";

export const GROUNDING_SCHEMA_VERSION = "1";

export const STALENESS_MS = 3 * 24 * 60 * 60 * 1000;

export type OutcomeGoal = {
  statement: string;
  source: "user" | "inferred";
  confidence: "high" | "medium" | "low";
};

export type CrossRepoDep = {
  direction: "consumes_from" | "feeds_into";
  target: string;
  description: string;
};

export type LanguageHardConstraint = {
  capability: string;
  allowedLanguages: string[];
};

export type ProjectSummary = {
  purpose: string;

  keyCapabilities: string[];

  capabilityTags: string[];

  capabilities: CapabilitySpec[];

  currentTech: Record<string, string>;

  outcomeGoals: OutcomeGoal[];

  crossRepoDependencies: CrossRepoDep[];

  languageSignals: {
    hardConstraints: LanguageHardConstraint[];
    detected: string[];
  };

  vaultConcepts?: VaultConcept[];

  grounding?: {
    sha?: string;
    codeHash?: string;
    schemaVersion?: string;
    at?: string;
  };

  generatedAt: string;
  sourceFiles: string[];
  llmModel: string;
  promptVersion: string;
};

export type VaultConcept = {
  title: string;
  grounds?: string[];
  links?: { to: string; rel?: "relates" | "refines" | "depends" | "same-as" | "contrast" }[];
};

export type SummarizeInput = {
  name: string;
  slug: string;
  readmeMd: string | null;
  claudeMd: string | null;
  techSummary: string | null;
  agentReport?: string | null;
  shape: import("./loader").ProjectShape | null;
};

const PER_FILE_CHARS = 8000;
const TOTAL_INPUT_CHARS = 48000;
const FILE_TREE_CAP = 250;
const STRUCTURED_PROMPT_CHARS = 24_000;

const SYSTEM_PROMPT = `You extract a structured summary of a software project so that another
system (replen) can later find tools and libraries that would improve the
project's outcomes.

Your job is CONTEXT, not RECOMMENDATIONS:
- Describe what the project is for, what it does, what outcomes the author
  cares about, and any genuine technical constraints.
- Do NOT suggest tools, libraries, or improvements. That's a separate step.
- Do NOT identify gaps. That's a separate step.

Rules:
- If the user has stated an outcome verbatim in their docs (e.g. "I want
  faster scrapes"), lift it word-for-word. Mark it source="user", confidence="high".
- If you infer an outcome that wasn't stated, mark source="inferred" and
  self-rate confidence based on how clearly the docs support it.
- Language is a SOFT signal. Only list a hardConstraint when the runtime
  GENUINELY forces a language (e.g. "browser-runtime UI code must compile
  to JavaScript"). Backend services, data pipelines, scrapers, ML inference
  — none of these are hard language constraints.
- currentTech is descriptive context, never used as a filter for what to
  recommend. A TypeScript project can absolutely use a Python tool via a
  sidecar process.
- If the docs are sparse, the summary should be sparse. Don't pad. Don't
  invent capabilities or outcomes that aren't grounded in the input.
- The "Repo file tree" + "Structured signal files" sections (when present)
  are GROUND TRUTH about the project's actual shape. Trust them over the
  prose docs when they conflict — a docs description of "we use Postgres"
  with no schema file is weaker evidence than a tree showing
  prisma/schema.prisma with explicit models. Mention specific filenames /
  directories in currentTech where they tell the matching system something
  precise (e.g. currentTech.images: "branded social cards rendered in
  lib/social/imageRenderer.ts").
- capabilityTags are the most important field for matching. They are SHORT,
  GitHub-searchable TECHNICAL capability terms — the tech the project uses or
  needs, NOT its UI features and NOT its domain. 1-4 words each, in the
  vocabulary real OSS repos use in their description/topics. Derive them from
  the deps, imports, file tree, and configs — not just prose.
  Aim for 8-15 tags, and be SPECIFIC — specific tags match far better than
  broad ones. Break a broad capability into the concrete techniques the project
  actually uses. "web scraping" is OK, but if the code does more, emit the
  precise sub-capabilities too: "headless browser", "cloudflare bypass",
  "anti-bot evasion", "proxy rotation", "session handling". Prefer the precise
  term a library would describe itself with. Examples:
    - a scraper that beats Cloudflare with a headless browser and rotates auth →
      ["web scraping","headless browser","cloudflare bypass","anti-bot evasion",
       "proxy rotation","session handling","captcha solving","rate limiting"]
    - a defense map UI that shows drone imagery and scores threats →
      ["computer vision","object detection","image segmentation",
       "satellite imagery","geospatial mapping","sensor fusion",
       "Bayesian inference","realtime streaming"]
  Each tag must be something you could paste into GitHub search and get
  relevant libraries back. FORBIDDEN: the project's own name, domain words
  ("defense","fintech"), UI features ("dashboard","map view"), vague terms
  ("data","api","backend"), and — IMPORTANT — AI-tooling / assistant config
  (Claude Code, Cursor, Copilot, MCP, agents, hooks, "Claude Code
  Configuration"). Those describe HOW the project is developed, not what it
  DOES — ignore them even when CLAUDE.md / AGENTS.md / GEMINI.md mention them.
  Be specific and thorough about the project's REAL technical work, not generic.
- "capabilities" is the GROUNDED form of capabilityTags — emit one object per
  tag. Each has:
    - "tag": the same short GitHub-searchable term.
    - "descriptor": one grounded sentence that disambiguates it — WHAT DATA it
      operates on, the SPECIFIC task, and any key constraint. This is critical:
      "anomaly detection" is ambiguous (images? telemetry?), but "rule-based
      anomaly detection over drone telemetry time-series — link-loss, GPS-drop,
      battery-sag; no ML" is not. Ground it in the file tree / configs / deps,
      not marketing. Avoid the project's domain words; describe the tech.
    - "modality": the data modality this capability operates on, as an array from
      EXACTLY this set: ["image","video","timeseries","tabular","text","audio",
      "geospatial","graph","3d","code","network"]. Use [] only if genuinely
      none apply. A satellite-imagery segmenter is ["image","geospatial"]; a
      telemetry detector is ["timeseries"]; a recsys is ["tabular"].
    - "mechanism": one grounded phrase for HOW this is implemented — the execution
      approach, data-flow, or algorithm the code ACTUALLY uses. This is distinct
      from "descriptor" (WHAT it does): mechanism is HOW. Examples: "price-time
      priority order book in a hand-written binary heap", "change-data-capture via
      Postgres logical replication slots", "regex + cheerio DOM extraction, no
      headless browser". Read it from the imports and the code, not marketing.
      Omit if the docs/code genuinely don't reveal it.
    - "maturity": how the capability is built, from EXACTLY: "hand-rolled"
      (implemented from scratch — a from-scratch parser, an in-house queue: a
      REPLACEMENT opportunity), "library-backed" (delegated to a mature library —
      already solved), or "mixed" (partly both). Judge from the imports: code that
      calls a well-known library for the job is "library-backed"; a from-scratch
      implementation is "hand-rolled". Omit if genuinely unclear. This is the key
      signal for whether a candidate could make the capability better.

Output JSON only. No prose before or after. Schema:
{
  "purpose": "string (1 sentence + 2-4 sentence elaboration)",
  "keyCapabilities": ["3-8 short noun phrases"],
  "capabilityTags": ["3-10 short GitHub-searchable tech capability terms"],
  "capabilities": [
    { "tag": "...", "descriptor": "grounded one-liner", "mechanism": "how it's implemented (optional)", "maturity": "hand-rolled" | "library-backed" | "mixed", "modality": ["image", ...] }
  ],
  "currentTech": { "web": "...", "scraping": "...", ... },
  "outcomeGoals": [
    { "statement": "...", "source": "user" | "inferred", "confidence": "high" | "medium" | "low" }
  ],
  "crossRepoDependencies": [
    { "direction": "consumes_from" | "feeds_into", "target": "...", "description": "..." }
  ],
  "languageSignals": {
    "hardConstraints": [{ "capability": "...", "allowedLanguages": ["..."] }],
    "detected": ["..."]
  }
}`;

function buildUserPrompt(input: SummarizeInput): string {
  const parts: string[] = [`Project: ${input.name} (slug: ${input.slug})`];
  const claudeMd = (input.claudeMd ?? "").slice(0, PER_FILE_CHARS);
  const readmeMd = (input.readmeMd ?? "").slice(0, PER_FILE_CHARS);
  const techSummary = (input.techSummary ?? "").slice(0, 2000);
  const agentReport = (input.agentReport ?? "").slice(0, PER_FILE_CHARS);
  if (agentReport) parts.push(`\n--- Agent project report (GROUND TRUTH — the user's coding agent's code-read understanding; weight this highest) ---\n${agentReport}`);
  if (claudeMd) parts.push(`\n--- CLAUDE.md ---\n${claudeMd}`);
  if (readmeMd) parts.push(`\n--- README.md ---\n${readmeMd}`);
  if (techSummary) parts.push(`\n--- techSummary (manifest digest) ---\n${techSummary}`);
  if (input.shape) {
    const { fileTree, structured } = input.shape;
    if (fileTree.length > 0) {
      const stride = Math.max(1, Math.ceil(fileTree.length / FILE_TREE_CAP));
      const sampled = stride === 1 ? fileTree : fileTree.filter((_, i) => i % stride === 0);
      parts.push(`\n--- Repo file tree (${fileTree.length} files; showing ${sampled.length}) ---\n${sampled.join("\n")}`);
    }
    if (structured.length > 0) {
      const trimmed = structured.slice(0, STRUCTURED_PROMPT_CHARS);
      parts.push(`\n--- Structured signal files (schemas, configs, diagrams) ---\n${trimmed}`);
    }
  }
  const joined = parts.join("\n");
  return joined.length > TOTAL_INPUT_CHARS ? joined.slice(0, TOTAL_INPUT_CHARS) : joined;
}

function coerceSummary(raw: unknown, model: string, sourceFiles: string[]): ProjectSummary {
  const o = (raw ?? {}) as Record<string, unknown>;
  const langSig = (o.languageSignals ?? {}) as Record<string, unknown>;
  return {
    purpose: typeof o.purpose === "string" ? o.purpose : "",
    keyCapabilities: Array.isArray(o.keyCapabilities) ? o.keyCapabilities.filter((s): s is string => typeof s === "string") : [],
    capabilityTags: Array.isArray(o.capabilityTags) ? o.capabilityTags.filter((s): s is string => typeof s === "string") : [],
    capabilities: Array.isArray(o.capabilities)
      ? o.capabilities
          .map((c) => {
            const cc = (c ?? {}) as Record<string, unknown>;
            const tag = typeof cc.tag === "string" ? cc.tag.trim() : null;
            if (!tag) return null;
            const descriptor = typeof cc.descriptor === "string" ? cc.descriptor.trim() : "";
            const modality = coerceModalities(cc.modality);
            const mechanism = typeof cc.mechanism === "string" && cc.mechanism.trim() ? cc.mechanism.trim().slice(0, 500) : undefined;
            const maturity = coerceMaturity(cc.maturity) ?? undefined;
            return { tag, descriptor, modality: modality.length ? modality : inferCapabilityModality(tag, descriptor), provenance: "inferred", mechanism, maturity } as CapabilitySpec;
          })
          .filter((c): c is CapabilitySpec => c !== null)
      : [],
    currentTech: (o.currentTech && typeof o.currentTech === "object" && !Array.isArray(o.currentTech))
      ? Object.fromEntries(
          Object.entries(o.currentTech as Record<string, unknown>).filter(([, v]) => typeof v === "string"),
        ) as Record<string, string>
      : {},
    outcomeGoals: Array.isArray(o.outcomeGoals)
      ? o.outcomeGoals
          .map((g) => {
            const gg = (g ?? {}) as Record<string, unknown>;
            const statement = typeof gg.statement === "string" ? gg.statement : null;
            if (!statement) return null;
            const source = gg.source === "user" ? "user" : "inferred";
            const confRaw = gg.confidence;
            const confidence: "high" | "medium" | "low" =
              source === "user" ? "high" :
              confRaw === "high" || confRaw === "medium" || confRaw === "low" ? confRaw : "medium";
            return { statement, source, confidence } as OutcomeGoal;
          })
          .filter((g): g is OutcomeGoal => g !== null)
      : [],
    crossRepoDependencies: Array.isArray(o.crossRepoDependencies)
      ? o.crossRepoDependencies
          .map((d) => {
            const dd = (d ?? {}) as Record<string, unknown>;
            const direction = dd.direction === "feeds_into" ? "feeds_into" : "consumes_from";
            const target = typeof dd.target === "string" ? dd.target : null;
            const description = typeof dd.description === "string" ? dd.description : "";
            if (!target) return null;
            return { direction, target, description } as CrossRepoDep;
          })
          .filter((d): d is CrossRepoDep => d !== null)
      : [],
    languageSignals: {
      hardConstraints: Array.isArray(langSig.hardConstraints)
        ? langSig.hardConstraints
            .map((c) => {
              const cc = (c ?? {}) as Record<string, unknown>;
              const capability = typeof cc.capability === "string" ? cc.capability : null;
              const allowed = Array.isArray(cc.allowedLanguages)
                ? cc.allowedLanguages.filter((s): s is string => typeof s === "string")
                : [];
              if (!capability || allowed.length === 0) return null;
              return { capability, allowedLanguages: allowed } as LanguageHardConstraint;
            })
            .filter((c): c is LanguageHardConstraint => c !== null)
        : [],
      detected: Array.isArray(langSig.detected)
        ? langSig.detected.filter((s): s is string => typeof s === "string")
        : [],
    },
    generatedAt: new Date().toISOString(),
    sourceFiles,
    llmModel: model,
    promptVersion: PROMPT_VERSION,
  };
}

export async function generateProjectSummary(input: SummarizeInput): Promise<ProjectSummary | null> {
  if (!input.claudeMd && !input.readmeMd && !input.techSummary && !input.agentReport) {
    return null;
  }
  const sourceFiles = [
    input.agentReport ? "agentReport" : null,
    input.claudeMd ? "CLAUDE.md" : null,
    input.readmeMd ? "README.md" : null,
    input.techSummary ? "techSummary" : null,
  ].filter((s): s is string => s !== null);

  const model = triageModel();
  const res = await chatCompletion(
    {
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(input) },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_tokens: 2000,
    },
    { timeoutMs: 60_000, retries: 1 },
  );
  const text = res.choices?.[0]?.message?.content ?? "{}";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    console.warn(`[summarize] ${input.slug} returned non-JSON: ${(e as Error).message}; sample: ${text.slice(0, 200)}`);
    return null;
  }
  const summary = coerceSummary(parsed, model, sourceFiles);
  const depCaps = capabilitiesFromDeps(parseTechSummaryDeps(input.techSummary));
  summary.capabilityTags = mergeCapabilityTags(summary.capabilityTags, depCaps);
  summary.capabilities = reconcileCapabilities(summary.capabilityTags, summary.capabilities);
  return summary;
}

export function reconcileCapabilities(tags: string[], specs: CapabilitySpec[]): CapabilitySpec[] {
  const byTag = new Map<string, CapabilitySpec>();
  for (const s of specs) {
    const k = s.tag.trim().toLowerCase();
    if (k && !byTag.has(k)) byTag.set(k, s);
  }
  const out: CapabilitySpec[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    const k = tag.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const s = byTag.get(k);
    if (s) {
      out.push({ tag, descriptor: s.descriptor, modality: s.modality.length ? s.modality : inferCapabilityModality(tag, s.descriptor), provenance: s.provenance ?? (s.descriptor ? "grounded" : "inferred"), paths: s.paths, mechanism: s.mechanism, maturity: s.maturity });
    } else {
      out.push({ tag, descriptor: "", modality: inferCapabilityModality(tag), provenance: "extracted" });
    }
  }
  return out;
}

export function summaryIsGrounded(summaryJson: string | null): boolean {
  if (!summaryJson) return false;
  try {
    const s = JSON.parse(summaryJson) as Partial<ProjectSummary>;
    if (s.grounding && (s.grounding.sha || s.grounding.schemaVersion || s.grounding.at)) return true;
    return Array.isArray(s.capabilities) && s.capabilities.some((c) => c?.provenance === "grounded");
  } catch {
    return false;
  }
}

export function preserveGroundedFields(target: ProjectSummary, prevJson: string | null): void {
  if (!prevJson) return;
  let prev: ProjectSummary;
  try { prev = JSON.parse(prevJson) as ProjectSummary; } catch { return; }
  target.capabilities = prev.capabilities;
  target.capabilityTags = prev.capabilityTags;
  target.grounding = prev.grounding;
  target.vaultConcepts = prev.vaultConcepts;
  if (typeof prev.purpose === "string" && prev.purpose.trim()) target.purpose = prev.purpose;
  if (Array.isArray(prev.outcomeGoals) && prev.outcomeGoals.some((g) => g?.source === "user")) {
    target.outcomeGoals = prev.outcomeGoals;
  }
}

export function needsRegeneration(args: {
  summaryJson: string | null;
  summaryHash: string | null;
  summaryGeneratedAt: Date | null;
  summaryPromptVersion: string | null;
  currentProfileHash: string;
}): { regen: boolean; reason: string } {
  if (summaryIsGrounded(args.summaryJson)) return { regen: false, reason: "grounded-protected" };
  if (!args.summaryJson) return { regen: true, reason: "no-summary" };
  if (args.summaryHash !== args.currentProfileHash) return { regen: true, reason: "profile-hash-changed" };
  if (args.summaryPromptVersion !== PROMPT_VERSION) return { regen: true, reason: "prompt-version-bumped" };
  if (!args.summaryGeneratedAt) return { regen: true, reason: "no-timestamp" };
  const ageMs = Date.now() - args.summaryGeneratedAt.getTime();
  if (ageMs > STALENESS_MS) return { regen: true, reason: `older-than-${Math.floor(STALENESS_MS / 86400000)}d` };
  return { regen: false, reason: "fresh" };
}

export function needsReground(args: {
  summaryJson: string | null;
  localHead?: string | null;
  now?: number;
  throttleHours?: number;
  upgradeDocInferred?: boolean;
}): { reground: boolean; reason: string } {
  if (!summaryIsGrounded(args.summaryJson)) {
    if (args.upgradeDocInferred && args.localHead && args.summaryJson) {
      return { reground: true, reason: "doc-inferred" };
    }
    return { reground: false, reason: "not-grounded" };
  }
  let g: ProjectSummary["grounding"] | undefined;
  try { g = (JSON.parse(args.summaryJson as string) as ProjectSummary).grounding; } catch { }
  const now = args.now ?? Date.now();
  const throttleMs = Math.max(0, args.throttleHours ?? 24) * 3600 * 1000;
  const atMs = g?.at ? Date.parse(g.at) : NaN;
  if (Number.isFinite(atMs) && now - atMs < throttleMs) return { reground: false, reason: "throttled" };
  if ((g?.schemaVersion ?? "") !== GROUNDING_SCHEMA_VERSION) return { reground: true, reason: "schema-stale" };
  if (args.localHead && g?.sha && args.localHead !== g.sha) return { reground: true, reason: "code-drift" };
  return { reground: false, reason: "current" };
}
