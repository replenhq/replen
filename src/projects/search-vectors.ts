import { chatCompletion, triageModel } from "../analyzer/llm";
import type { ProjectSummary } from "./summarize";

export const VECTORS_PROMPT_VERSION = "4";

export const VECTORS_STALENESS_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_VECTORS = 5;
const MAX_TERMS_PER_VECTOR = 4;

export type SearchVector = {
  outcome: string;
  outcomeSource: "user" | "inferred";
  outcomeConfidence: "high" | "medium";
  queryTerms: string[];
  languageConstraint: string[] | null;
  reasoning: string;
};

export type SkippedGoal = {
  outcome: string;
  confidence: "medium" | "low";
};

export type ProjectSearchVectors = {
  vectors: SearchVector[];
  skippedLowConfidence: SkippedGoal[];
  confidenceFloor: "high" | "medium";
  generatedAt: string;
  sourceSummaryHash: string;
  llmModel: string;
  promptVersion: string;
};

const SYSTEM_PROMPT = `You generate targeted GitHub search queries for a software project, based on
the OUTCOMES its owner has said they care about.

INPUT: a structured project summary containing purpose, capabilities,
outcome goals (with source + confidence), current tech, and any HARD
language constraints. You read ONLY this summary.

OUTPUT: a small set of search vectors. Each vector targets ONE outcome goal
and provides 1-4 concrete GitHub search phrases.

RULES (these are not optional):

1. A "confidence floor" is set per-project in the user message. Skip any
   outcome whose effective confidence is below the floor:
   - floor=high: emit vectors for source=user OR confidence=high only.
     Skip medium and low (add to "skippedLowConfidence").
   - floor=medium: emit vectors for source=user OR confidence in (high, medium).
     Skip only low (add to "skippedLowConfidence").
   The floor=medium case fires only when the project has zero
   high-confidence outcomes — without it Replen returns nothing.

2. Each query phrase must be CONCRETE *and* SHORT. GitHub search matches
   against repo name/description/topics — long sentence-like phrases never
   appear verbatim there. Rules:
   - Tool names: 1-3 words ("scrapling", "playwright stealth", "argon2id")
   - Technical terms: 2-4 words ("cloudflare bypass", "concept drift",
     "Bayesian inference", "model monitoring")
   - Capabilities: 2-4 words ("incremental static regeneration",
     "explainable AI", "decision support")
   FORBIDDEN: sentences or 5+ word compound phrases like
   "explainable AI for course of action selection",
   "pairwise operator comparison UI",
   "operator benchmarking dashboard for SOP".
   Also FORBIDDEN: vague single terms — "AI tools", "modern libraries",
   "scraping" (alone), "performance improvements", "better alternatives".
   If you can't compress an idea to ≤4 words, find a related broader term
   that real repos actually use in their descriptions, or drop the phrase.

3. If you cannot generate at least ONE concrete phrase for an outcome, omit
   that vector entirely. Returning fewer high-quality vectors beats returning
   many vague ones.

4. Cap each vector at 4 phrases. Cap total vectors at 5. If the summary has
   more eligible outcomes than that, take the top 5 by source order:
   "user"-sourced first, then "inferred + high" — pick the most actionable.

5. Language constraints flow through from the summary's languageSignals.hardConstraints
   ONLY. If an outcome's underlying capability matches a hardConstraint
   capability, copy its allowedLanguages array into the vector. Otherwise
   set languageConstraint to null. NEVER invent a constraint.

6. "outcome" must be the verbatim statement from the summary's outcomeGoals.
   "outcomeSource" and "outcomeConfidence" must match the source data.

7. "reasoning" is 1-2 sentences explaining what these phrases target and why
   they fit the outcome. This text appears in the UI so the user can see
   what Replen is about to do.

Output JSON only. No prose before or after. Schema:
{
  "vectors": [
    {
      "outcome": "verbatim outcome from summary",
      "outcomeSource": "user" | "inferred",
      "outcomeConfidence": "high" | "medium",
      "queryTerms": ["concrete phrase 1", "concrete phrase 2"],
      "languageConstraint": null | ["ts", "js"],
      "reasoning": "1-2 sentences"
    }
  ],
  "skippedLowConfidence": [
    { "outcome": "the skipped outcome", "confidence": "medium" | "low" }
  ]
}`;

function buildUserPrompt(summary: ProjectSummary, confidenceFloor: "high" | "medium"): string {
  const json = JSON.stringify(summary, null, 2);
  const body = json.length > 8000 ? json.slice(0, 8000) : json;
  return `Confidence floor for this project: ${confidenceFloor}\n\nProject summary:\n\n${body}\n\nGenerate search vectors per the rules.`;
}

function coerceVectors(
  raw: unknown,
  summary: ProjectSummary,
  summaryHash: string,
  model: string,
  confidenceFloor: "high" | "medium",
): ProjectSearchVectors {
  const o = (raw ?? {}) as Record<string, unknown>;
  const validOutcomeStatements = new Set(summary.outcomeGoals.map((g) => g.statement));

  const vectors: SearchVector[] = [];

  const capVec = capabilityVector(summary);
  if (capVec) vectors.push(capVec);

  const vectorsRaw = Array.isArray(o.vectors) ? o.vectors : [];
  for (const v of vectorsRaw) {
    if (vectors.length >= MAX_VECTORS) break;
    const vv = (v ?? {}) as Record<string, unknown>;
    const outcome = typeof vv.outcome === "string" ? vv.outcome : null;
    if (!outcome) continue;

    const matchedGoal = summary.outcomeGoals.find((g) => g.statement === outcome)
      ?? summary.outcomeGoals.find((g) => normalize(g.statement) === normalize(outcome));
    if (!matchedGoal) continue;

    const effectiveConfidence: "high" | "medium" | "low" =
      matchedGoal.source === "user" ? "high" : matchedGoal.confidence;
    const accept = confidenceFloor === "high"
      ? effectiveConfidence === "high"
      : effectiveConfidence === "high" || effectiveConfidence === "medium";
    if (!accept) continue;
    const vectorConfidence: "high" | "medium" =
      effectiveConfidence === "high" ? "high" : "medium";

    const queryTerms = Array.isArray(vv.queryTerms)
      ? Array.from(
          new Set(
            vv.queryTerms
              .filter((t): t is string => typeof t === "string")
              .map((t) => t.trim())
              .filter((t) => t.length >= 2 && t.length <= 80)
              .filter((t) => !isVaguePhrase(t))
              .filter((t) => !isTooLong(t)),
          ),
        ).slice(0, MAX_TERMS_PER_VECTOR)
      : [];
    if (queryTerms.length === 0) continue;

    const languageConstraint = Array.isArray(vv.languageConstraint) && vv.languageConstraint.length > 0
      ? vv.languageConstraint.filter((s): s is string => typeof s === "string")
      : null;

    const reasoning = typeof vv.reasoning === "string" ? vv.reasoning : "";

    vectors.push({
      outcome: matchedGoal.statement,
      outcomeSource: matchedGoal.source,
      outcomeConfidence: vectorConfidence,
      queryTerms,
      languageConstraint,
      reasoning,
    });
  }

  const usedOutcomes = new Set(vectors.map((v) => v.outcome));
  const skippedLowConfidence: SkippedGoal[] = [];
  for (const g of summary.outcomeGoals) {
    if (usedOutcomes.has(g.statement)) continue;
    const confidence = g.source === "user" ? "high" : g.confidence;
    const wasEligible = confidenceFloor === "high"
      ? confidence === "high"
      : confidence === "high" || confidence === "medium";
    if (wasEligible) continue;
    skippedLowConfidence.push({
      outcome: g.statement,
      confidence: confidence as "medium" | "low",
    });
  }

  return {
    vectors,
    skippedLowConfidence,
    confidenceFloor,
    generatedAt: new Date().toISOString(),
    sourceSummaryHash: summaryHash,
    llmModel: model,
    promptVersion: VECTORS_PROMPT_VERSION,
  };
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

function capabilityVector(summary: ProjectSummary): SearchVector | null {
  const terms = Array.from(
    new Set(
      (summary.capabilityTags ?? [])
        .filter((t): t is string => typeof t === "string")
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && t.length <= 80)
        .filter((t) => !isVaguePhrase(t))
        .filter((t) => !isTooLong(t)),
    ),
  ).slice(0, MAX_TERMS_PER_VECTOR);
  if (terms.length === 0) return null;
  return {
    outcome: "technical capabilities",
    outcomeSource: "inferred",
    outcomeConfidence: "high",
    queryTerms: terms,
    languageConstraint: null,
    reasoning: "Searching for libraries that fill the project's technical capabilities (faceted matching).",
  };
}

const VAGUE_PATTERNS = [
  /^ai (tools|libraries|frameworks)$/i,
  /^modern\b/i,
  /^better\b/i,
  /^improvements?$/i,
  /^alternatives?$/i,
  /^performance$/i,
  /^scraping$/i,
  /^libraries$/i,
  /^tools$/i,
  /^frameworks?$/i,
];
function isVaguePhrase(s: string): boolean {
  const t = s.trim();
  if (!/\s/.test(t) && t.length > 5 && /^[a-z]+$/.test(t)) return true;
  return VAGUE_PATTERNS.some((re) => re.test(t));
}

function isTooLong(s: string): boolean {
  return s.trim().split(/\s+/).length > 4;
}

export async function generateSearchVectors(
  summary: ProjectSummary,
  summaryHash: string,
): Promise<ProjectSearchVectors | null> {
  const hasHigh = summary.outcomeGoals.some((g) => g.source === "user" || g.confidence === "high");
  const confidenceFloor: "high" | "medium" = hasHigh ? "high" : "medium";

  const hasEligibleAtFloor = summary.outcomeGoals.some((g) => {
    const c = g.source === "user" ? "high" : g.confidence;
    return confidenceFloor === "high" ? c === "high" : c === "high" || c === "medium";
  });
  if (!hasEligibleAtFloor) {
    const capVec = capabilityVector(summary);
    return {
      vectors: capVec ? [capVec] : [],
      skippedLowConfidence: summary.outcomeGoals.map((g) => ({
        outcome: g.statement,
        confidence: (g.source === "user" ? "high" : g.confidence) as "medium" | "low",
      })),
      confidenceFloor,
      generatedAt: new Date().toISOString(),
      sourceSummaryHash: summaryHash,
      llmModel: triageModel(),
      promptVersion: VECTORS_PROMPT_VERSION,
    };
  }

  const model = triageModel();
  const res = await chatCompletion(
    {
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(summary, confidenceFloor) },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_tokens: 2500,
    },
    { timeoutMs: 60_000, retries: 1 },
  );
  const text = res.choices?.[0]?.message?.content ?? "{}";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    console.warn(`[search-vectors] returned non-JSON: ${(e as Error).message}; sample: ${text.slice(0, 200)}`);
    return null;
  }
  return coerceVectors(parsed, summary, summaryHash, model, confidenceFloor);
}

export function vectorsNeedRegeneration(args: {
  searchVectorsJson: string | null;
  searchVectorsSummaryHash: string | null;
  searchVectorsGeneratedAt: Date | null;
  searchVectorsPromptVersion: string | null;
  currentSummaryHash: string | null;
}): { regen: boolean; reason: string } {
  if (!args.currentSummaryHash) return { regen: false, reason: "no-summary-yet" };
  if (!args.searchVectorsJson) return { regen: true, reason: "no-vectors" };
  if (args.searchVectorsSummaryHash !== args.currentSummaryHash) {
    return { regen: true, reason: "summary-changed" };
  }
  if (args.searchVectorsPromptVersion !== VECTORS_PROMPT_VERSION) {
    return { regen: true, reason: "vectors-prompt-version-bumped" };
  }
  if (!args.searchVectorsGeneratedAt) return { regen: true, reason: "no-timestamp" };
  const ageMs = Date.now() - args.searchVectorsGeneratedAt.getTime();
  if (ageMs > VECTORS_STALENESS_MS) {
    return { regen: true, reason: `older-than-${Math.floor(VECTORS_STALENESS_MS / 86400000)}d` };
  }
  return { regen: false, reason: "fresh" };
}
