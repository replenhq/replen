import { chatCompletion, triageModel } from "./llm";

export type KeywordDerivationInput = {
  slug: string;
  name: string;
  readmeMd: string | null;
  claudeMd: string | null;
  techSummary: string | null;
};

const SYSTEM_PROMPT = `You read project docs and extract the 3-5 GitHub-searchable keywords that best describe the project's domain and stack. Output ONLY the keywords as a comma-separated list, lowercase, hyphenated. No prose, no quotes, no numbering. Prefer specific technical terms over generic ones (e.g. "object-detection" over "machine-learning", "next-app-router" over "web-framework").`;

function buildUserPrompt(p: KeywordDerivationInput): string {
  const parts: string[] = [`Project: ${p.name} (${p.slug})`];
  if (p.techSummary) parts.push(`Tech: ${p.techSummary}`);
  if (p.claudeMd) parts.push(`CLAUDE.md (first 2000 chars):\n${p.claudeMd.slice(0, 2000)}`);
  if (p.readmeMd) parts.push(`README (first 3000 chars):\n${p.readmeMd.slice(0, 3000)}`);
  parts.push("\nReturn 3-5 keywords, comma-separated.");
  return parts.join("\n\n");
}

export async function deriveSearchKeywords(p: KeywordDerivationInput): Promise<string | null> {
  if (!p.readmeMd && !p.claudeMd && !p.techSummary) {
    console.log(`[keywords] ${p.slug}: no docs to read, skipping`);
    return null;
  }
  const userPrompt = buildUserPrompt(p);
  let raw = "";
  try {
    const res = await chatCompletion({
      model: triageModel(),
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 80,
      temperature: 0.2,
    });
    raw = res.choices?.[0]?.message?.content ?? "";
  } catch (e) {
    console.warn(`[keywords] ${p.slug}: LLM derivation failed: ${(e as Error).message}`);
  }

  const llmResult = normalize(raw);
  if (llmResult) return llmResult;

  if (raw.trim().length > 0) {
    console.warn(`[keywords] ${p.slug}: LLM returned unparseable content (len=${raw.length}): ${raw.slice(0, 120).replace(/\n/g, " ")}`);
  }
  const fallback = heuristicKeywords(p);
  if (fallback) {
    console.log(`[keywords] ${p.slug}: using heuristic fallback: ${fallback}`);
    return fallback;
  }
  return null;
}

function heuristicKeywords(p: KeywordDerivationInput): string | null {
  const tokens = new Set<string>();
  if (p.techSummary) {
    const depMatch = p.techSummary.match(/deps?:\s*([^\n]+)/i);
    if (depMatch) {
      for (const t of depMatch[1].split(",").slice(0, 4)) {
        const cleaned = t.trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
        if (cleaned.length >= 3 && cleaned.length <= 30) tokens.add(cleaned);
      }
    }
  }
  const SLUG_NOISE = new Set(["app", "site", "api", "web", "ui", "frontend", "backend", "v1", "v2", "v3", "stage", "test", "demo", "old", "new"]);
  for (const t of p.slug.toLowerCase().split(/[-_]/)) {
    if (t.length >= 3 && !SLUG_NOISE.has(t) && !/^\d+$/.test(t)) tokens.add(t);
  }
  if (tokens.size === 0) return null;
  return [...tokens].slice(0, 5).join(",");
}

function normalize(raw: string): string | null {
  const cleaned = raw
    .replace(/^\s*keywords?\s*:\s*/i, "")
    .replace(/^["'\s]+|["'\s.]+$/g, "")
    .split(/[,\n]/)
    .map((t) => t.trim().toLowerCase().replace(/^[*\-\d.)\s]+/, "").replace(/[^a-z0-9-]/g, ""))
    .filter((t) => t.length >= 2 && t.length <= 40);
  if (cleaned.length === 0) return null;
  return [...new Set(cleaned)].slice(0, 5).join(",");
}
