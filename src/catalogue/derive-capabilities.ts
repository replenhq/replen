import { db, schema } from "../db/client";
import { isNotNull } from "drizzle-orm";

const STOP_TOPICS = new Set([
  "javascript", "typescript", "python", "java", "golang", "go", "rust", "ruby",
  "php", "cpp", "c", "csharp", "swift", "kotlin", "scala", "dart", "elixir",
  "nodejs", "node", "deno", "bun", "react", "reactjs", "vue", "vuejs", "angular",
  "svelte", "nextjs", "nuxt", "django", "flask", "fastapi", "rails", "spring",
  "dotnet", "laravel", "express", "library", "libraries", "framework", "sdk",
  "api", "apis", "cli", "tool", "tools", "toolkit", "app", "application",
  "open-source", "opensource", "hacktoberfest", "awesome", "awesome-list",
  "boilerplate", "starter", "template", "example", "examples", "demo", "sample",
  "tutorial", "course", "learning", "book", "documentation", "docs", "guide",
  "windows", "linux", "macos", "android", "ios", "web", "frontend", "backend",
  "fullstack", "self-hosted", "selfhosted", "docker", "kubernetes", "cloud",
  "database", "data", "software", "programming", "developer-tools", "devtools",
  "pytorch", "tensorflow", "keras", "jax", "scikit-learn", "sklearn", "numpy",
  "pandas", "opencv", "openai", "anthropic", "langchain", "llamaindex", "ollama",
  "huggingface", "transformers", "pydantic", "sqlalchemy", "redis", "postgresql",
  "postgres", "mongodb", "mysql", "sqlite", "kafka", "rabbitmq", "elasticsearch",
  "graphql", "grpc", "webpack", "vite", "babel", "eslint", "prettier", "jest",
  "pytest", "tailwindcss", "tailwind", "bootstrap", "electron", "flutter",
  "ai", "llm", "llms", "rag", "genai", "generative-ai", "artificial-intelligence",
  "machine-intelligence", "chatgpt", "gpt", "gpt-4", "gpt4", "chatbot", "chatbots",
  "ai-agents", "agents", "agent", "agentic", "mcp", "prompt", "prompts", "chatglm",
  "claude", "claude-code", "claudecode", "copilot", "github-copilot", "cursor",
  "codex", "gemini", "model-context-protocol", "claude-code-configuration",
  "automation", "productivity", "monitoring", "analytics", "dashboard", "ui", "ux",
  "security", "privacy", "performance", "testing", "deployment", "scalability",
]);

export function looksLikeHype(name: string, description: string | null): boolean {
  const n = name.toLowerCase();
  const d = (description ?? "").toLowerCase();
  if (/(^|[-_])skills?([-_]|$)|awesome|cheat-?sheet|roadmap|interview|handbook|курс|prompts?$/.test(n)) return true;
  if (/\b(curated list|collection of|list of|prompts? for|cheat ?sheet|study guide|learn \w+ in)\b/.test(d)) return true;
  return false;
}

function normTopic(t: string): string {
  return t.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

export function isStopTopic(label: string): boolean {
  const lower = label.toLowerCase();
  const n = normTopic(label);
  return STOP_TOPICS.has(lower) || STOP_TOPICS.has(n) || STOP_TOPICS.has(n.replace(/ /g, "-"));
}

export async function deriveCapabilitiesFromTopics(opts?: {
  minRepos?: number;
  max?: number;
}): Promise<{ candidates: string[]; scanned: number }> {
  const minRepos = Math.max(2, opts?.minRepos ?? 5);
  const max = Math.max(1, opts?.max ?? 150);

  const rows = await db.select({ topics: schema.catalogueRepos.topics }).from(schema.catalogueRepos).where(isNotNull(schema.catalogueRepos.topics));
  const freq = new Map<string, number>();
  for (const r of rows) {
    let ts: string[] = [];
    try { ts = r.topics ? JSON.parse(r.topics) : []; } catch { continue; }
    const seen = new Set<string>();
    for (const raw of ts) {
      if (typeof raw !== "string") continue;
      const t = normTopic(raw);
      if (t.length < 3 || t.length > 40) continue;
      if (t.split(" ").length > 4) continue;
      if (STOP_TOPICS.has(raw.toLowerCase()) || STOP_TOPICS.has(t)) continue;
      if (seen.has(t)) continue;
      seen.add(t);
      freq.set(t, (freq.get(t) ?? 0) + 1);
    }
  }

  const existing = new Set(
    (await db.select({ label: schema.catalogueCapabilities.label }).from(schema.catalogueCapabilities))
      .map((r) => r.label.toLowerCase()),
  );

  const candidates = [...freq.entries()]
    .filter(([t, c]) => c >= minRepos && !existing.has(t))
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t)
    .slice(0, max);

  return { candidates, scanned: rows.length };
}
