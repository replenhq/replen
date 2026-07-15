import type { Fetcher, FetchedCandidate, FetcherContext } from "./types";
import { inferRepoShape } from "./repo-shape";
import { shouldSkip } from "./big-co";
import { readRunOrEnv } from "../analyzer/run-context";

const SINCE_DATE = process.env.REPLEN_RECENT_REPOS_SINCE ?? "2025-09-01";
const MIN_STARS = parseInt(process.env.GH_SEARCH_RECENT_MIN_STARS ?? "200", 10);
const PER_LANG_CAP = parseInt(process.env.GH_SEARCH_RECENT_PER_LANG ?? "10", 10);
const MAX_LANGS = 5;

const FALLBACK_LANGS = ["TypeScript", "Python", "Rust", "Go"];

export const ghSearchRecentFetcher: Fetcher = {
  name: "gh-search-recent",
  async run(ctx?: FetcherContext): Promise<FetchedCandidate[]> {
    const detected = (ctx?.detectedLanguages ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const langs = detected.length > 0 ? detected.slice(0, MAX_LANGS) : FALLBACK_LANGS;
    const slices = ["", ...langs];
    console.log(`[gh-search-recent] since=${SINCE_DATE} slices: ${slices.map((l) => l || "all").join(",")}`);

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "replen/0.1",
    };
    const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");
    if (ghToken) headers.Authorization = `Bearer ${ghToken}`;

    const out: FetchedCandidate[] = [];
    const seen = new Set<string>();

    for (const lang of slices) {
      const langClause = lang ? `language:${lang} ` : "";
      const q = `${langClause}created:>${SINCE_DATE} stars:>=${MIN_STARS} fork:false archived:false`;
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_LANG_CAP}`;

      let items: Array<Record<string, unknown>> = [];
      try {
        const res = await fetch(url, { headers });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          console.warn(`[gh-search-recent] ${lang || "all"}: HTTP ${res.status} ${body.slice(0, 200)}`);
          continue;
        }
        const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
        items = json.items ?? [];
      } catch (e) {
        console.warn(`[gh-search-recent] ${lang || "all"}: fetch failed: ${(e as Error).message}`);
        continue;
      }

      let kept = 0;
      for (const item of items) {
        const fullName = String(item.full_name ?? "");
        const [owner, name] = fullName.split("/");
        if (!owner || !name) continue;
        const key = `${owner.toLowerCase()}/${name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
        const verdict = shouldSkip(owner, stars);
        if (verdict.skip) continue;

        const description = String(item.description ?? "").trim();
        const createdAt = item.created_at ? new Date(String(item.created_at)) : null;
        const pushedAt = item.pushed_at ? new Date(String(item.pushed_at)) : null;
        const language = item.language ? String(item.language) : null;
        const license =
          item.license && typeof item.license === "object" && item.license !== null
            ? String((item.license as { spdx_id?: unknown }).spdx_id ?? "")
            : null;

        const topicsRaw = Array.isArray(item.topics) ? (item.topics as unknown[]).filter((t) => typeof t === "string") as string[] : [];
        out.push({
          source: lang ? `gh-search-recent:${lang}` : "gh-search-recent:all",
          sourceItemId: fullName,
          title: `${fullName} - ${description}`.slice(0, 280),
          url: `https://github.com/${fullName}`,
          githubUrl: `https://github.com/${fullName}`,
          author: owner,
          score: stars,
          postedAt: createdAt ?? pushedAt,
          createdAt,
          raw: {
            owner,
            name,
            description,
            stars,
            language,
            license,
            createdAt: createdAt?.toISOString() ?? null,
            pushedAt: pushedAt?.toISOString() ?? null,
            lang,
            sinceDate: SINCE_DATE,
            topics: topicsRaw,
          },
          primaryLanguage: language,
          topics: topicsRaw,
          repoShape: inferRepoShape({ name, description, topics: topicsRaw }),
        });
        kept++;
      }
      console.log(`[gh-search-recent] ${lang || "all"}: ${items.length} hits, ${kept} kept`);
    }
    return out;
  },
};
