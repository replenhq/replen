import type { Fetcher, FetchedCandidate, FetcherContext } from "./types";
import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";
import { readRunOrEnv } from "../analyzer/run-context";
import { shouldSkip } from "./big-co";
import type { ProjectSearchVectors, SearchVector } from "../projects/search-vectors";

const PER_VECTOR_RESULTS = parseInt(process.env.GH_TARGETED_PER_VECTOR ?? "6", 10);
const FRESHNESS_DAYS = parseInt(process.env.GH_TARGETED_FRESHNESS_DAYS ?? "365", 10);
const MIN_STARS = parseInt(process.env.GH_TARGETED_MIN_STARS ?? "30", 10);
const PER_USER_SEARCH_BUDGET = parseInt(process.env.GH_TARGETED_BUDGET ?? "20", 10);
const MAX_PROJECTS = parseInt(process.env.GH_TARGETED_MAX_PROJECTS ?? "10", 10);

export const ghTargetedSearchFetcher: Fetcher = {
  name: "gh-targeted",
  async run(ctx?: FetcherContext): Promise<FetchedCandidate[]> {
    if (!ctx?.userId) return [];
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
    if (projects.length === 0) return [];

    const targetProjects = projects.slice(0, MAX_PROJECTS);
    const pushedAfter = isoDateNDaysAgo(FRESHNESS_DAYS);
    const out: FetchedCandidate[] = [];
    const seenOwnerName = new Set<string>();
    let budgetRemaining = PER_USER_SEARCH_BUDGET;

    const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "replen/0.1",
    };
    if (ghToken) headers.Authorization = `Bearer ${ghToken}`;

    for (const project of targetProjects) {
      if (budgetRemaining <= 0) {
        console.warn(`[gh-targeted] user=${userId} search budget exhausted; remaining projects skipped`);
        break;
      }
      if (!project.searchVectorsJson) continue;

      let parsed: ProjectSearchVectors;
      try {
        parsed = JSON.parse(project.searchVectorsJson) as ProjectSearchVectors;
      } catch {
        console.warn(`[gh-targeted] user=${userId} ${project.slug}: malformed search_vectors_json`);
        continue;
      }
      if (!parsed.vectors?.length) continue;

      for (const vector of parsed.vectors) {
        if (budgetRemaining <= 0) break;
        const q = buildQuery(vector, pushedAfter);
        if (!q) continue;
        const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${PER_VECTOR_RESULTS}`;

        budgetRemaining--;
        let items: Array<Record<string, unknown>> = [];
        try {
          const res = await fetch(url, { headers });
          if (!res.ok) {
            const body = await res.text().catch(() => "");
            console.warn(`[gh-targeted] ${project.slug} "${vector.outcome.slice(0, 50)}…": HTTP ${res.status} ${body.slice(0, 200)}`);
            continue;
          }
          const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
          items = json.items ?? [];
        } catch (e) {
          console.warn(`[gh-targeted] ${project.slug}: fetch failed`, e);
          continue;
        }

        let kept = 0;
        for (const item of items) {
          const fullName = String(item.full_name ?? "");
          const [owner, name] = fullName.split("/");
          if (!owner || !name) continue;
          if (seenOwnerName.has(fullName)) continue;
          const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
          const verdict = shouldSkip(owner, stars);
          if (verdict.skip) continue;
          seenOwnerName.add(fullName);

          const description = String(item.description ?? "").trim();
          const pushedAt = item.pushed_at ? new Date(String(item.pushed_at)) : null;
          const primaryLanguage = typeof item.language === "string" ? item.language : null;

          out.push({
            source: `gh-targeted:${project.slug}`,
            sourceItemId: fullName,
            title: `${fullName} - ${description}`.slice(0, 280),
            url: `https://github.com/${fullName}`,
            githubUrl: `https://github.com/${fullName}`,
            author: owner,
            score: stars,
            postedAt: pushedAt,
            raw: {
              owner,
              name,
              description,
              stars,
              primaryLanguage,
              projectSlug: project.slug,
              projectId: project.id,
              outcome: vector.outcome,
              outcomeSource: vector.outcomeSource,
              outcomeConfidence: vector.outcomeConfidence,
              query: q,
            },
          });
          kept++;
        }
        console.log(`[gh-targeted] user=${userId} ${project.slug} "${vector.outcome.slice(0, 60)}…": ${kept} kept (q="${q.slice(0, 120)}…")`);
      }
    }

    console.log(`[gh-targeted] user=${userId} done; ${out.length} candidates from ${PER_USER_SEARCH_BUDGET - budgetRemaining} searches`);
    return out;
  },
};

export function buildQuery(vector: SearchVector, pushedAfter: string): string | null {
  const terms = vector.queryTerms
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 80)
    .slice(0, 4);
  if (terms.length === 0) return null;

  const wrapped = terms.map((t) => {
    const clean = t.replace(/["']/g, "").trim();
    return /\s/.test(clean) ? `"${clean}"` : clean;
  });
  const orClause = wrapped.length === 1 ? wrapped[0] : `(${wrapped.join(" OR ")})`;

  let q = `${orClause} pushed:>${pushedAfter} stars:>=${MIN_STARS} archived:false`;
  if (vector.languageConstraint && vector.languageConstraint.length > 0) {
    q += ` language:${vector.languageConstraint[0]}`;
  }
  return q.length > 250 ? q.slice(0, 250) : q;
}

function isoDateNDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
