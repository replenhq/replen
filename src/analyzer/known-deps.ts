import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";
import { parseManifests } from "../projects/manifest-parser";
import { GitHubApiError, fetchFile } from "../github/repo-content";
import ecosystemMainstream from "../datasets/ecosystem-mainstream.json";

function ecosystemKeyFor(lang: string): string | null {
  const l = lang.toLowerCase().trim();
  if (l === "typescript" || l === "javascript" || l === "tsx" || l === "jsx") return "ts-js";
  if (l === "python") return "python";
  if (l === "rust") return "rust";
  if (l === "go") return "go";
  if (l === "java" || l === "kotlin") return "java-kotlin";
  if (l === "swift") return "swift";
  return null;
}

function seedMainstream(known: Set<string>, detectedLanguagesCsv: string | null): void {
  if (!detectedLanguagesCsv) return;
  const langs = detectedLanguagesCsv.split(",").map((s) => s.trim()).filter(Boolean);
  const seeded = new Set<string>();
  for (const lang of langs) {
    const key = ecosystemKeyFor(lang);
    if (!key || seeded.has(key)) continue;
    seeded.add(key);
    const raw = (ecosystemMainstream as unknown as Record<string, unknown>)[key];
    const list = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    for (const name of list) known.add(name.toLowerCase());
  }
}

export async function getKnownDeps(userId: number, ghToken: string | null | undefined): Promise<Set<string>> {
  const known = new Set<string>();
  const settings = await db
    .select({ detectedLanguages: schema.userSettings.detectedLanguages })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .get();
  seedMainstream(known, settings?.detectedLanguages ?? null);
  if (!ghToken) return known;

  const projects = await db
    .select({
      id: schema.projectProfiles.id,
      slug: schema.projectProfiles.slug,
      githubFullName: schema.projectProfiles.githubFullName,
    })
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));

  for (const p of projects) {
    if (!p.githubFullName || !/^[\w.-]+\/[\w.-]+$/.test(p.githubFullName)) continue;
    const [owner, name] = p.githubFullName.split("/");
    let manifest;
    try {
      manifest = await parseManifests(async (filename) => {
        try { return await fetchFile(owner, name, filename, ghToken); }
        catch (e) {
          if (e instanceof GitHubApiError && (e.status === 403 || e.status === 429)) throw e;
          return null;
        }
      });
    } catch (e) {
      if (e instanceof GitHubApiError) {
        console.warn(`[known-deps] GitHub API ${e.status} fetching manifests for ${p.slug}; bailing dep enumeration`);
        return known;
      }
      console.warn(`[known-deps] ${p.slug} manifest fetch failed:`, e);
      continue;
    }
    if (!manifest.hasManifest) continue;
    for (const d of manifest.deps) {
      addDepTokens(known, d.name);
    }
  }

  console.log(`[known-deps] user=${userId} ${known.size} dep tokens across ${projects.length} projects`);
  return known;
}

function addDepTokens(set: Set<string>, depName: string): void {
  const lower = depName.toLowerCase();
  set.add(lower);
  const scoped = /^@([\w-]+)\/(.+)$/.exec(lower);
  if (scoped) {
    set.add(scoped[1]);
    set.add(scoped[2]);
    set.add(`${scoped[1]}-${scoped[2]}`);
    set.add(`${scoped[2]}-${scoped[1]}`);
  }
}

export function isUserKnown(
  candidate: { owner?: string | null; name?: string | null },
  known: Set<string>,
): boolean {
  if (known.size === 0) return false;
  const owner = candidate.owner?.toLowerCase();
  const name = candidate.name?.toLowerCase();
  if (owner && known.has(owner)) return true;
  if (name && known.has(name)) return true;
  return false;
}
