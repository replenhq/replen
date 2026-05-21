export type RepoShape = "library" | "framework" | "app" | "template" | "tutorial" | "aggregator" | "unknown";

type Input = {
  name?: string | null;
  description?: string | null;
  topics?: string[] | null;
};

const TUTORIAL_HITS = /\b(tutorial|course|exercises|learn(?:ing)?|cheat[-\s]?sheet|study[-\s]?guide|handbook|primer|workshop|bootcamp)\b/i;
const TEMPLATE_HITS = /\b(template|starter|boilerplate|scaffold|seed[-\s]?project|skeleton)\b/i;
const FRAMEWORK_HITS = /\b(framework|opinionated|full[-\s]?stack)\b/i;
const APP_HITS = /\b(self[-\s]?host(?:ed)?|deploy(?:able)?|dashboard|admin\s+panel)\b/i;
const AGGREGATOR_HITS =
  /\b(platform|unified\s+interface|all[-\s]?in[-\s]?one|aggregator|toolkit|workbench|orchestrat(?:or|ion)|connector\s+library|sdk\s+suite|integration\s+(?:hub|platform))\b/i;
const BUNDLING_HITS = /\b(\d{2,}\+?\s*(?:integrations?|tools?|connectors?|toolkits?|providers?)|every\s+(?:major\s+)?(?:api|tool|integration))\b/i;
const LIBRARY_TOPIC_HITS = new Set([
  "library", "package", "module", "npm-package", "pypi-package",
  "rust-crate", "go-module", "typescript-library", "javascript-library",
  "python-library", "node-module",
]);
const APP_TOPIC_HITS = new Set([
  "self-hosted", "application", "web-app", "cli", "desktop-app",
  "electron-app", "ios-app", "android-app",
]);

export function inferRepoShape(input: Input): RepoShape {
  const name = (input.name ?? "").toLowerCase();
  const description = (input.description ?? "").toLowerCase();
  const topics = (input.topics ?? []).map((t) => t.toLowerCase());

  if (name.startsWith("awesome-") || name === "awesome") return "aggregator";
  if (topics.some((t) => t === "awesome-list" || t === "awesome" || t === "curated-list")) return "aggregator";

  if (TUTORIAL_HITS.test(name) || TUTORIAL_HITS.test(description)) return "tutorial";
  if (topics.some((t) => /(tutorial|course|cheatsheet|study-guide|learn)/.test(t))) return "tutorial";

  if (TEMPLATE_HITS.test(name) || TEMPLATE_HITS.test(description)) return "template";
  if (topics.some((t) => /(template|starter|boilerplate|scaffold)/.test(t))) return "template";

  if (AGGREGATOR_HITS.test(description) || BUNDLING_HITS.test(description)) return "aggregator";
  if (topics.some((t) => /(platform|sdk-suite|orchestrator|integration-platform)/.test(t))) return "aggregator";

  if (FRAMEWORK_HITS.test(description)) return "framework";
  if (topics.some((t) => t === "framework" || t.endsWith("-framework"))) return "framework";

  if (APP_HITS.test(description)) return "app";
  if (topics.some((t) => APP_TOPIC_HITS.has(t))) return "app";

  if (topics.some((t) => LIBRARY_TOPIC_HITS.has(t))) return "library";
  if (description.length > 40 && /[a-z]/.test(name)) return "library";

  return "unknown";
}
