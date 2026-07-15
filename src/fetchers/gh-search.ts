import type { Fetcher, FetchedCandidate, FetcherContext } from "./types";
import { inferRepoShape } from "./repo-shape";
import { db, schema } from "../db/client";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { deriveSearchKeywords } from "../analyzer/keywords";
import { shouldSkip } from "./big-co";
import { readRunOrEnv } from "../analyzer/run-context";

const PER_PROJECT_CAP = parseInt(process.env.GH_SEARCH_PER_PROJECT ?? "8", 10);
const FRESHNESS_DAYS = parseInt(process.env.GH_SEARCH_FRESHNESS_DAYS ?? "21", 10);
const MIN_STARS = parseInt(process.env.GH_SEARCH_MIN_STARS ?? "30", 10);
const MAX_PROJECTS = parseInt(process.env.GH_SEARCH_MAX_PROJECTS ?? "10", 10);

export const ghSearchFetcher: Fetcher = {
  name: "gh-search",
  async run(ctx?: FetcherContext): Promise<FetchedCandidate[]> {
    if (!ctx?.userId) {
      console.log("[gh-search] no userId in context; skipping");
      return [];
    }
    const userId = ctx.userId;

    const projects = await db
      .select()
      .from(schema.projectProfiles)
      .where(
        and(
          eq(schema.projectProfiles.userId, userId),
          eq(schema.projectProfiles.active, true),
          eq(schema.projectProfiles.included, true),
        ),
      )
      .orderBy(schema.projectProfiles.id);

    if (projects.length === 0) {
      console.log(`[gh-search] user=${userId} no active+included projects; skipping`);
      return [];
    }

    const targetProjects = projects.slice(0, MAX_PROJECTS);
    const pushedAfter = isoDateNDaysAgo(FRESHNESS_DAYS);
    const out: FetchedCandidate[] = [];

    for (const project of targetProjects) {
      let keywords = project.searchKeywords;
      if (!keywords) {
        console.log(`[gh-search] user=${userId} deriving keywords for ${project.slug}`);
        keywords = await deriveSearchKeywords({
          slug: project.slug,
          name: project.name,
          readmeMd: project.readmeMd,
          claudeMd: project.claudeMd,
          techSummary: project.techSummary,
        });
        if (!keywords) {
          console.log(`[gh-search] user=${userId} ${project.slug}: no keywords derivable, skipping`);
          continue;
        }
        await db
          .update(schema.projectProfiles)
          .set({ searchKeywords: keywords })
          .where(eq(schema.projectProfiles.id, project.id));
      }

      const tokens = keywords.split(",").map((t) => t.trim()).filter(Boolean);
      if (tokens.length === 0) continue;

      const orClause = tokens.map((t) => `topic:${t} OR "${t.replace(/-/g, " ")}"`).join(" OR ");
      const q = `(${orClause}) pushed:>${pushedAfter} stars:>=${MIN_STARS}`;
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${PER_PROJECT_CAP}`;

      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "replen/0.1",
      };
      const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");
      if (ghToken) headers.Authorization = `Bearer ${ghToken}`;

      let items: Array<Record<string, unknown>> = [];
      try {
        const res = await fetch(url, { headers });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          console.warn(`[gh-search] ${project.slug}: HTTP ${res.status} ${body.slice(0, 200)}`);
          continue;
        }
        const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
        items = json.items ?? [];
      } catch (e) {
        console.warn(`[gh-search] ${project.slug}: fetch failed`, e);
        continue;
      }

      let kept = 0;
      for (const item of items) {
        const fullName = String(item.full_name ?? "");
        const [owner, name] = fullName.split("/");
        if (!owner || !name) continue;
        const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
        const verdict = shouldSkip(owner, stars);
        if (verdict.skip) continue;
        const description = String(item.description ?? "").trim();
        const pushedAt = item.pushed_at ? new Date(String(item.pushed_at)) : null;
        const createdAt = item.created_at ? new Date(String(item.created_at)) : null;
        const language = typeof item.language === "string" ? item.language : null;
        const topicsRaw = Array.isArray(item.topics) ? (item.topics as unknown[]).filter((t) => typeof t === "string") as string[] : [];
        out.push({
          source: `gh-search:${project.slug}`,
          sourceItemId: fullName,
          title: `${fullName} - ${description}`.slice(0, 280),
          url: `https://github.com/${fullName}`,
          githubUrl: `https://github.com/${fullName}`,
          author: owner,
          score: stars,
          postedAt: pushedAt,
          createdAt,
          raw: { owner, name, description, stars, query: q, projectSlug: project.slug, language, topics: topicsRaw, createdAt: createdAt?.toISOString() ?? null },
          primaryLanguage: language,
          topics: topicsRaw,
          repoShape: inferRepoShape({ name, description, topics: topicsRaw }),
        });
        kept++;
      }
      console.log(`[gh-search] user=${userId} ${project.slug}: ${kept} kept (q="${q.slice(0, 120)}")`);
    }

    return out;
  },
};

function isoDateNDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

void sql;
void isNotNull;
