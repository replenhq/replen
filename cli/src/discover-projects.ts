import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join, basename } from "node:path";

export type DiscoveredProject = {
  localPath: string;
  slug: string;
  name: string;
  githubFullName: string;
  tags: string[];
  primaryLanguage: string | null;
};

const SCAN_ROOTS = ["github", "code", "projects"];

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

export function discoverProjects(): DiscoveredProject[] {
  const out: DiscoveredProject[] = [];
  const home = homedir();
  for (const root of SCAN_ROOTS) {
    const rootPath = join(home, root);
    if (!existsSync(rootPath)) continue;
    let entries: string[];
    try { entries = readdirSync(rootPath); } catch { continue; }
    for (const dirName of entries) {
      if (dirName.startsWith(".") || dirName === "node_modules") continue;
      const localPath = join(rootPath, dirName);
      try {
        if (!statSync(localPath).isDirectory()) continue;
        if (!existsSync(join(localPath, ".git"))) continue;
      } catch { continue; }

      const githubFullName = readGitRemote(localPath);
      if (!githubFullName) continue;

      const { name, tags, primaryLanguage } = extractMetadata(localPath, dirName);
      const slug = normaliseSlug(dirName);
      out.push({ localPath, slug, name, githubFullName, tags, primaryLanguage });
    }
  }
  return out;
}

function normaliseSlug(dirName: string): string {
  return dirName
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
  const m = url.match(/github\.com[:/]([^/]+)\/([^/?#]+?)(?:\.git)?$/i);
  if (!m) return null;
  return `${m[1]}/${m[2]}`;
}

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
      if (typeof pkg.name === "string" && pkg.name.length > 0) name = pkg.name;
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
