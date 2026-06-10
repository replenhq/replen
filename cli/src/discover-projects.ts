import { type Dirent, readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, basename } from "node:path";

export type DiscoveredProject = {
  localPath: string;
  slug: string;
  name: string;
  githubFullName: string | null;
  tags: string[];
  primaryLanguage: string | null;
};

export type DiscoveryResult = {
  projects: DiscoveredProject[];
  nonGithubSkipped: number;
  scannedRoots: string[];
};

const MAX_DEPTH = 4;

const EXCLUDE_NAMES = new Set<string>([
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  "vendor",
  ".cache",
  ".npm",
  ".yarn",
  ".pnpm-store",
  ".turbo",
  ".terraform",
  ".venv",
  "venv",
  "__pycache__",
  "Library",
  "Applications",
  "System",
  "Pictures",
  "Movies",
  "Music",
  "Downloads",
  "Public",
  "Desktop",
  ".local",
  ".config",
  "snap",
]);

const DEP_TO_TAGS: Array<{ match: RegExp; tags: string[] }> = [
  { match: /^next$/, tags: ["next.js"] },
  { match: /^react$/, tags: ["react"] },
  { match: /^vue$/, tags: ["vue"] },
  { match: /^svelte$/, tags: ["svelte"] },
  { match: /^solid-js$/, tags: ["solid"] },
  { match: /^astro$/, tags: ["astro"] },
  { match: /^remix-run\//, tags: ["remix"] },
  { match: /^express$/, tags: ["express"] },
  { match: /^fastify$/, tags: ["fastify"] },
  { match: /^hono$/, tags: ["hono"] },
  { match: /^nestjs\//, tags: ["nestjs"] },
  { match: /^prisma$/, tags: ["prisma"] },
  { match: /^@prisma\/client$/, tags: ["prisma"] },
  { match: /^drizzle-orm/, tags: ["drizzle"] },
  { match: /^kysely$/, tags: ["kysely"] },
  { match: /^typeorm$/, tags: ["typeorm"] },
  { match: /^mongoose$/, tags: ["mongoose"] },
  { match: /postgres|pg$/, tags: ["postgres"] },
  { match: /^mysql/, tags: ["mysql"] },
  { match: /^redis|^ioredis$/, tags: ["redis"] },
  { match: /^bullmq$/, tags: ["bullmq", "queue"] },
  { match: /^bee-queue$/, tags: ["bee-queue", "queue"] },
  { match: /^node-cron$/, tags: ["cron"] },
  { match: /^openai$/, tags: ["openai"] },
  { match: /^@anthropic-ai\//, tags: ["anthropic"] },
  { match: /^langchain/, tags: ["langchain"] },
  { match: /^next-auth$/, tags: ["next-auth"] },
  { match: /^@auth\//, tags: ["next-auth"] },
  { match: /firebase/, tags: ["firebase"] },
  { match: /^@aws-sdk\//, tags: ["aws"] },
  { match: /^@vercel\//, tags: ["vercel"] },
  { match: /^@cloudflare\//, tags: ["cloudflare"] },
  { match: /^viem$/, tags: ["viem", "web3"] },
  { match: /^ethers$/, tags: ["ethers", "web3"] },
  { match: /^wagmi$/, tags: ["wagmi", "web3"] },
  { match: /^@matterlabs\//, tags: ["zksync"] },
  { match: /^sharp$/, tags: ["images"] },
  { match: /^@napi-rs\/canvas$/, tags: ["canvas", "images"] },
  { match: /ffmpeg/, tags: ["ffmpeg"] },
  { match: /^torch$/, tags: ["pytorch"] },
  { match: /^tensorflow$/, tags: ["tensorflow"] },
  { match: /^fastapi$/, tags: ["fastapi"] },
  { match: /^flask$/, tags: ["flask"] },
  { match: /^django$/, tags: ["django"] },
  { match: /^segmentation-models-pytorch$/, tags: ["pytorch", "segmentation"] },
  { match: /^albumentations$/, tags: ["augmentation"] },
  { match: /^scikit-learn$/, tags: ["ml"] },
];

export function discoverProjects(roots: string[]): DiscoveryResult {
  const seenPaths = new Set<string>();
  const seenGithub = new Set<string>();
  const projects: DiscoveredProject[] = [];
  let nonGithubSkipped = 0;
  const scannedRoots = Array.from(new Set(roots.filter(existsAndIsDir)));

  for (const root of scannedRoots) {
    for (const repoPath of walkForGitRepos(root, 0)) {
      if (seenPaths.has(repoPath)) continue;
      seenPaths.add(repoPath);

      const githubFullName = readGitRemote(repoPath);
      const dirName = basename(repoPath);

      if (!githubFullName) {
        nonGithubSkipped++;
        continue;
      }
      if (seenGithub.has(githubFullName)) continue;
      seenGithub.add(githubFullName);

      const repoName = githubFullName.split("/").pop() || dirName;
      const { name, tags, primaryLanguage } = extractMetadata(repoPath, repoName);
      projects.push({
        localPath: repoPath,
        slug: normaliseSlug(repoName),
        name,
        githubFullName,
        tags,
        primaryLanguage,
      });
    }
  }

  disambiguateSlugs(projects);

  return { projects, nonGithubSkipped, scannedRoots };
}

function disambiguateSlugs(projects: DiscoveredProject[]): void {
  const counts = new Map<string, number>();
  for (const p of projects) counts.set(p.slug, (counts.get(p.slug) ?? 0) + 1);
  const used = new Set<string>();
  for (const p of projects) {
    if ((counts.get(p.slug) ?? 0) <= 1 && !used.has(p.slug)) {
      used.add(p.slug);
      continue;
    }
    const owner = (p.githubFullName ?? "").split("/")[0] ?? "";
    let candidate = normaliseSlug(`${p.slug}-${owner}`);
    let n = 2;
    while (used.has(candidate)) {
      candidate = normaliseSlug(`${p.slug}-${owner}-${n++}`);
    }
    p.slug = candidate;
    used.add(candidate);
  }
}

function* walkForGitRepos(dir: string, depth: number): Generator<string> {
  if (depth > MAX_DEPTH) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  if (entries.some((e) => e.name === ".git" && (e.isDirectory() || e.isSymbolicLink()))) {
    yield dir;
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".")) continue;
    if (EXCLUDE_NAMES.has(entry.name)) continue;
    yield* walkForGitRepos(join(dir, entry.name), depth + 1);
  }
}

function existsAndIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function normaliseSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "project";
}

function readGitRemote(repoPath: string): string | null {
  let url: string;
  try {
    url = execSync("git remote get-url origin", {
      cwd: repoPath,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 3000,
    }).trim();
  } catch {
    return null;
  }
  const m = url.match(/(?:github\.com|github-[a-z0-9_-]+)[:/]([^/]+)\/([^/?#]+?)(?:\.git)?$/i);
  if (!m) return null;
  return `${m[1]}/${m[2]}`;
}

const GENERIC_PROJECT_NAMES = new Set([
  "nextn", "next-app", "create-next-app", "nextjs", "next", "my-app", "myapp",
  "my-project", "myproject", "app", "web", "webapp", "frontend", "backend",
  "client", "server", "project", "vite-project", "vite-app", "react-app",
  "turborepo", "my-turborepo", "monorepo", "example", "template", "starter",
  "boilerplate", "hello-world", "test", "demo", "untitled",
]);
const isGenericProjectName = (n: string) => GENERIC_PROJECT_NAMES.has(n.trim().toLowerCase());

function extractMetadata(repoPath: string, fallbackName: string): {
  name: string;
  tags: string[];
  primaryLanguage: string | null;
} {
  const tags = new Set<string>();
  let name = fallbackName;
  let primaryLanguage: string | null = null;

  const pkgPath = join(repoPath, "package.json");
  if (existsSync(pkgPath)) {
    primaryLanguage = "TypeScript";
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string;
        keywords?: string[];
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (typeof pkg.name === "string" && pkg.name.length > 0 && !isGenericProjectName(pkg.name)) name = pkg.name;
      if (Array.isArray(pkg.keywords)) {
        for (const k of pkg.keywords) {
          if (typeof k === "string" && k.length > 0 && k.length <= 40) {
            tags.add(k.toLowerCase());
          }
        }
      }
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if (deps["typescript"] !== undefined) {
        tags.add("typescript");
        primaryLanguage = "TypeScript";
      } else {
        try {
          const top = readdirSync(repoPath);
          if (top.some((f) => f.endsWith(".ts") || f.endsWith(".tsx"))) {
            tags.add("typescript");
            primaryLanguage = "TypeScript";
          } else {
            tags.add("javascript");
            primaryLanguage = "JavaScript";
          }
        } catch { }
      }
      for (const depName of Object.keys(deps)) {
        for (const { match, tags: ts } of DEP_TO_TAGS) {
          if (match.test(depName)) {
            for (const t of ts) tags.add(t);
          }
        }
      }
    } catch { }
  }

  const pyprojectPath = join(repoPath, "pyproject.toml");
  const requirementsPath = join(repoPath, "requirements.txt");
  if (existsSync(pyprojectPath) || existsSync(requirementsPath)) {
    primaryLanguage = "Python";
    tags.add("python");
    const text = [pyprojectPath, requirementsPath]
      .filter((p) => existsSync(p))
      .map((p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } })
      .join("\n");
    const depMatches = text.matchAll(/^\s*["']?([a-zA-Z0-9][\w.-]*)["']?\s*[><=!~]/gm);
    for (const dm of depMatches) {
      const depName = dm[1].toLowerCase();
      for (const { match, tags: ts } of DEP_TO_TAGS) {
        if (match.test(depName)) {
          for (const t of ts) tags.add(t);
        }
      }
    }
  }

  if (existsSync(join(repoPath, "Cargo.toml"))) {
    primaryLanguage = primaryLanguage ?? "Rust";
    tags.add("rust");
  }

  if (existsSync(join(repoPath, "go.mod"))) {
    primaryLanguage = primaryLanguage ?? "Go";
    tags.add("go");
  }

  if (existsSync(join(repoPath, "hardhat.config.js")) ||
      existsSync(join(repoPath, "hardhat.config.ts")) ||
      existsSync(join(repoPath, "foundry.toml"))) {
    tags.add("solidity");
    tags.add("web3");
  }

  return {
    name,
    tags: Array.from(tags).slice(0, 25),
    primaryLanguage,
  };
}
