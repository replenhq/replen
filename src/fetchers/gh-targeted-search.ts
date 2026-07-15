import type { Fetcher, FetchedCandidate, FetcherContext } from "./types";
import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";
import { readRunOrEnv } from "../analyzer/run-context";
import { shouldSkip } from "./big-co";
import type { ProjectSearchVectors } from "../projects/search-vectors";
import { uncoveredWaypoints } from "../graph/coverage";

const PER_TERM_RESULTS = parseInt(process.env.GH_TARGETED_PER_TERM ?? "5", 10);
const FRESHNESS_DAYS = parseInt(process.env.GH_TARGETED_FRESHNESS_DAYS ?? "365", 10);
const MIN_STARS = parseInt(process.env.GH_TARGETED_MIN_STARS ?? "30", 10);
const PER_USER_SEARCH_BUDGET = parseInt(process.env.GH_TARGETED_BUDGET ?? "25", 10);
const MAX_PROJECTS = parseInt(process.env.GH_TARGETED_MAX_PROJECTS ?? "10", 10);
const BLINDSPOT_MAX = Math.max(0, parseInt(process.env.GH_TARGETED_BLINDSPOTS ?? "3", 10) || 3);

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

        let keptForVector = 0;
        const queriesForVector: string[] = [];
        for (const term of vector.queryTerms) {
          if (budgetRemaining <= 0) break;
          const q = buildSingleTermQuery(term, vector.languageConstraint, pushedAfter);
          if (!q) continue;
          queriesForVector.push(q);
          const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${PER_TERM_RESULTS}`;

          budgetRemaining--;
          let items: Array<Record<string, unknown>> = [];
          try {
            const res = await fetch(url, { headers });
            if (!res.ok) {
              const body = await res.text().catch(() => "");
              console.warn(`[gh-targeted] ${project.slug} "${term}": HTTP ${res.status} ${body.slice(0, 200)}`);
              continue;
            }
            const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
            items = json.items ?? [];
          } catch (e) {
            console.warn(`[gh-targeted] ${project.slug} "${term}": fetch failed`, e);
            continue;
          }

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
            const createdAt = item.created_at ? new Date(String(item.created_at)) : null;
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
              createdAt,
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
                matchedTerm: term,
                query: q,
              },
            });
            keptForVector++;
          }
        }
        console.log(`[gh-targeted] user=${userId} ${project.slug} "${vector.outcome.slice(0, 60)}…": ${keptForVector} kept across ${queriesForVector.length} terms`);
      }
    }

    if (budgetRemaining > 0) {
      const goals = await db.select().from(schema.capabilityGoals)
        .where(and(eq(schema.capabilityGoals.userId, userId), eq(schema.capabilityGoals.status, "active")))
        .limit(3);
      for (const goal of goals) {
        if (budgetRemaining <= 0) break;
        const q = buildSingleTermQuery(goal.label, null, pushedAfter);
        if (!q) continue;
        budgetRemaining--;
        let items: Array<Record<string, unknown>> = [];
        try {
          const res = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${PER_TERM_RESULTS}`, { headers });
          if (!res.ok) { console.warn(`[gh-targeted] goal "${goal.label}": HTTP ${res.status}`); continue; }
          items = ((await res.json()) as { items?: Array<Record<string, unknown>> }).items ?? [];
        } catch (e) {
          console.warn(`[gh-targeted] goal "${goal.label}": fetch failed`, e);
          continue;
        }
        let kept = 0;
        const attributionSlug = goal.projectSlug ?? projects[0]?.slug;
        if (!attributionSlug) break;
        for (const item of items) {
          const fullName = String(item.full_name ?? "");
          const [owner, name] = fullName.split("/");
          if (!owner || !name || seenOwnerName.has(fullName)) continue;
          const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
          if (shouldSkip(owner, stars).skip) continue;
          seenOwnerName.add(fullName);
          out.push({
            source: `gh-targeted:${attributionSlug}`,
            sourceItemId: fullName,
            title: `${fullName} - ${String(item.description ?? "").trim()}`.slice(0, 280),
            url: `https://github.com/${fullName}`,
            githubUrl: `https://github.com/${fullName}`,
            author: owner,
            score: stars,
            postedAt: item.pushed_at ? new Date(String(item.pushed_at)) : null,
            createdAt: item.created_at ? new Date(String(item.created_at)) : null,
            raw: {
              owner, name,
              description: String(item.description ?? "").trim(),
              stars,
              primaryLanguage: typeof item.language === "string" ? item.language : null,
              projectSlug: attributionSlug,
              outcome: `user goal: ${goal.label}${goal.descriptor ? ` — ${goal.descriptor}` : ""}`,
              outcomeSource: "user-goal",
              outcomeConfidence: "high",
              matchedTerm: goal.label,
              query: q,
              goalId: goal.id,
            },
          });
          kept++;
        }
        console.log(`[gh-targeted] user=${userId} goal "${goal.label}": ${kept} kept`);
      }
    }

    if (budgetRemaining > 0 && BLINDSPOT_MAX > 0) {
      let spots: Awaited<ReturnType<typeof uncoveredWaypoints>> = [];
      try {
        spots = await uncoveredWaypoints(userId, BLINDSPOT_MAX);
      } catch (e) {
        console.warn(`[gh-targeted] user=${userId} blind-spot lookup failed:`, e);
      }
      for (const spot of spots) {
        if (budgetRemaining <= 0) break;
        const q = buildSingleTermQuery(spot.label, null, pushedAfter);
        if (!q) continue;
        budgetRemaining--;
        let items: Array<Record<string, unknown>> = [];
        try {
          const res = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${PER_TERM_RESULTS}`, { headers });
          if (!res.ok) {
            console.warn(`[gh-targeted] blind spot "${spot.label}": HTTP ${res.status}`);
            continue;
          }
          items = ((await res.json()) as { items?: Array<Record<string, unknown>> }).items ?? [];
        } catch (e) {
          console.warn(`[gh-targeted] blind spot "${spot.label}": fetch failed`, e);
          continue;
        }
        let kept = 0;
        for (const item of items) {
          const fullName = String(item.full_name ?? "");
          const [owner, name] = fullName.split("/");
          if (!owner || !name || seenOwnerName.has(fullName)) continue;
          const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
          if (shouldSkip(owner, stars).skip) continue;
          seenOwnerName.add(fullName);
          out.push({
            source: `gh-targeted:${spot.projectSlugs[0]}`,
            sourceItemId: fullName,
            title: `${fullName} - ${String(item.description ?? "").trim()}`.slice(0, 280),
            url: `https://github.com/${fullName}`,
            githubUrl: `https://github.com/${fullName}`,
            author: owner,
            score: stars,
            postedAt: item.pushed_at ? new Date(String(item.pushed_at)) : null,
            createdAt: item.created_at ? new Date(String(item.created_at)) : null,
            raw: {
              owner, name,
              description: String(item.description ?? "").trim(),
              stars,
              primaryLanguage: typeof item.language === "string" ? item.language : null,
              projectSlug: spot.projectSlugs[0],
              outcome: `coverage blind spot: nothing has ever been evaluated against "${spot.label}" (a waypoint capability)`,
              outcomeSource: "graph-coverage",
              outcomeConfidence: "medium",
              matchedTerm: spot.label,
              query: q,
              blindspot: true,
            },
          });
          kept++;
        }
        console.log(`[gh-targeted] user=${userId} blind spot "${spot.label}": ${kept} kept (projects: ${spot.projectSlugs.join(", ")})`);
      }
    }

    console.log(`[gh-targeted] user=${userId} done; ${out.length} candidates from ${PER_USER_SEARCH_BUDGET - budgetRemaining} searches`);
    return out;
  },
};

export function buildSingleTermQuery(
  term: string,
  languageConstraint: string[] | null,
  pushedAfter: string,
): string | null {
  const clean = term.replace(/["']/g, "").trim();
  if (clean.length < 2 || clean.length > 80) return null;
  let q = `${clean} pushed:>${pushedAfter} stars:>=${MIN_STARS} archived:false`;
  if (languageConstraint && languageConstraint.length > 0) {
    q += ` language:${languageConstraint[0]}`;
  }
  return q.length > 250 ? q.slice(0, 250) : q;
}

function isoDateNDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
