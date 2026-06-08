const ROLE_SUFFIXES = [
  "web", "webapp", "www", "site", "frontend", "front", "ui", "client", "app",
  "api", "backend", "back", "server", "service", "services", "worker", "workers",
  "cv", "ml", "ai", "engine", "core", "lib", "sdk", "cli", "infra", "infrastructure",
  "edge", "edge-agent", "agent", "agents", "daemon", "cron", "jobs", "job",
  "db", "database", "data", "admin", "dashboard", "mobile", "ios", "android",
  "desktop", "docs", "website", "landing", "marketing", "intel-engine",
  "parser-workers", "parser", "phase2", "phase1", "v2", "v1", "next", "legacy",
];

function parse(fullName: string): { owner: string; name: string } | null {
  const m = fullName.trim().toLowerCase().match(/^([^/]+)\/([^/]+)$/);
  if (!m) return null;
  return { owner: m[1], name: m[2] };
}

function stem(name: string): string {
  for (const suf of ROLE_SUFFIXES.sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`[-_]${suf.replace(/[-]/g, "[-_]")}$`);
    if (re.test(name)) return name.replace(re, "");
  }
  return name;
}

export function deriveProductKey(githubFullName: string | null | undefined): string | null {
  if (!githubFullName) return null;
  const p = parse(githubFullName);
  if (!p) return null;
  return `${p.owner}/${stem(p.name)}`;
}
