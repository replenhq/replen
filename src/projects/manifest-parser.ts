import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type DepEcosystem = "npm" | "python" | "cargo" | "go";
export type ProjectDep = {
  name: string;
  version: string;
  ecosystem: DepEcosystem;
  kind: "runtime" | "dev" | "build";
};

export type ManifestParseResult = {
  hasManifest: boolean;
  deps: ProjectDep[];
  filesRead: string[];
};

const MAX_DEPS_PER_PROJECT = 200;

export async function parseManifests(projectPath: string): Promise<ManifestParseResult> {
  const allDeps: ProjectDep[] = [];
  const filesRead: string[] = [];

  try {
    const buf = await readFile(join(projectPath, "package.json"), "utf8");
    const pkg = JSON.parse(buf) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      allDeps.push({ name, version, ecosystem: "npm", kind: "runtime" });
    }
    for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
      allDeps.push({ name, version, ecosystem: "npm", kind: "dev" });
    }
    for (const [name, version] of Object.entries(pkg.peerDependencies ?? {})) {
      allDeps.push({ name, version, ecosystem: "npm", kind: "runtime" });
    }
    if (pkg.dependencies || pkg.devDependencies) filesRead.push("package.json");
  } catch { }

  try {
    const buf = await readFile(join(projectPath, "pyproject.toml"), "utf8");
    const pyDeps = parsePyprojectDeps(buf);
    allDeps.push(...pyDeps);
    if (pyDeps.length > 0) filesRead.push("pyproject.toml");
  } catch { }

  try {
    const buf = await readFile(join(projectPath, "requirements.txt"), "utf8");
    const reqDeps = parseRequirementsTxt(buf);
    allDeps.push(...reqDeps);
    if (reqDeps.length > 0) filesRead.push("requirements.txt");
  } catch { }

  try {
    const buf = await readFile(join(projectPath, "Cargo.toml"), "utf8");
    const cargoDeps = parseCargoToml(buf);
    allDeps.push(...cargoDeps);
    if (cargoDeps.length > 0) filesRead.push("Cargo.toml");
  } catch { }

  try {
    const buf = await readFile(join(projectPath, "go.mod"), "utf8");
    const goDeps = parseGoMod(buf);
    allDeps.push(...goDeps);
    if (goDeps.length > 0) filesRead.push("go.mod");
  } catch { }

  const seen = new Set<string>();
  const deduped: ProjectDep[] = [];
  for (const d of allDeps) {
    const key = `${d.ecosystem}:${d.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(d);
    if (deduped.length >= MAX_DEPS_PER_PROJECT) break;
  }

  return {
    hasManifest: filesRead.length > 0,
    deps: deduped,
    filesRead,
  };
}

function parsePyprojectDeps(toml: string): ProjectDep[] {
  const deps: ProjectDep[] = [];

  const pep621Match = toml.match(/(?:^|\n)\s*dependencies\s*=\s*\[([\s\S]*?)\]/);
  if (pep621Match) {
    for (const item of pep621Match[1].matchAll(/["']([^"']+)["']/g)) {
      const dep = parsePep508Spec(item[1]);
      if (dep) deps.push({ ...dep, ecosystem: "python", kind: "runtime" });
    }
  }

  for (const m of toml.matchAll(/(?:^|\n)\s*optional-dependencies\s*=\s*\{([\s\S]*?)\}/g)) {
    for (const item of m[1].matchAll(/["']([^"']+)["']/g)) {
      const dep = parsePep508Spec(item[1]);
      if (dep) deps.push({ ...dep, ecosystem: "python", kind: "dev" });
    }
  }

  const sectionPatterns = [
    { re: /\[tool\.poetry\.dependencies\][\s\S]*?(?=\n\[|$)/, kind: "runtime" as const },
    { re: /\[tool\.poetry\.dev-dependencies\][\s\S]*?(?=\n\[|$)/, kind: "dev" as const },
    { re: /\[tool\.poetry\.group\.[^\]]+\.dependencies\][\s\S]*?(?=\n\[|$)/, kind: "dev" as const },
    { re: /\[tool\.uv\.dependencies\][\s\S]*?(?=\n\[|$)/, kind: "runtime" as const },
  ];
  for (const { re, kind } of sectionPatterns) {
    const m = toml.match(re);
    if (!m) continue;
    for (const line of m[0].split("\n")) {
      const kv = line.match(/^\s*([a-zA-Z0-9_.-]+)\s*=\s*(?:["']([^"']+)["']|\{)/);
      if (kv && kv[1] !== "python") {
        deps.push({ name: kv[1], version: kv[2] ?? "*", ecosystem: "python", kind });
      }
    }
  }

  return deps;
}

function parseRequirementsTxt(text: string): ProjectDep[] {
  const deps: ProjectDep[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("-") || line.includes("://")) continue;
    const dep = parsePep508Spec(line);
    if (dep) deps.push({ ...dep, ecosystem: "python", kind: "runtime" });
  }
  return deps;
}

function parsePep508Spec(spec: string): { name: string; version: string } | null {
  const m = spec.match(/^\s*([a-zA-Z0-9_.-]+(?:\[[^\]]+\])?)\s*([<>=!~]+\s*[^;]*)?/);
  if (!m) return null;
  const name = m[1].replace(/\[.+\]$/, "");
  const version = m[2] ? m[2].trim() : "*";
  return { name, version };
}

function parseCargoToml(toml: string): ProjectDep[] {
  const deps: ProjectDep[] = [];
  const sections = [
    { re: /\[dependencies\][\s\S]*?(?=\n\[|$)/, kind: "runtime" as const },
    { re: /\[dev-dependencies\][\s\S]*?(?=\n\[|$)/, kind: "dev" as const },
    { re: /\[build-dependencies\][\s\S]*?(?=\n\[|$)/, kind: "build" as const },
    { re: /\[workspace\.dependencies\][\s\S]*?(?=\n\[|$)/, kind: "runtime" as const },
  ];
  for (const { re, kind } of sections) {
    const m = toml.match(re);
    if (!m) continue;
    for (const line of m[0].split("\n")) {
      const kv = line.match(/^\s*([a-zA-Z0-9_-]+)\s*=\s*(?:["']([^"']+)["']|\{[^}]*version\s*=\s*["']([^"']+)["'][^}]*\}|\{)/);
      if (kv) {
        const version = kv[2] ?? kv[3] ?? "*";
        deps.push({ name: kv[1], version, ecosystem: "cargo", kind });
      }
    }
  }
  return deps;
}

function parseGoMod(text: string): ProjectDep[] {
  const deps: ProjectDep[] = [];
  for (const block of text.matchAll(/require\s*\(([\s\S]*?)\)/g)) {
    for (const line of block[1].split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      if (trimmed.includes("// indirect")) continue;
      const m = trimmed.match(/^(\S+)\s+(\S+)/);
      if (m) deps.push({ name: m[1], version: m[2], ecosystem: "go", kind: "runtime" });
    }
  }
  for (const m of text.matchAll(/^require\s+(\S+)\s+(\S+)\s*$/gm)) {
    deps.push({ name: m[1], version: m[2], ecosystem: "go", kind: "runtime" });
  }
  return deps;
}
