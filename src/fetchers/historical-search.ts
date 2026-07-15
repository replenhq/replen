import type { Fetcher, FetchedCandidate, FetcherContext } from "./types";
import { inferRepoShape } from "./repo-shape";
import { shouldSkip } from "./big-co";
import { readRunOrEnv } from "../analyzer/run-context";
import { db, schema } from "../db/client";
import { and, eq, like } from "drizzle-orm";

const WINDOWS_MONTHS = parseInt(process.env.HISTORICAL_WINDOWS_MONTHS ?? "24", 10);
const REFRESH_RECENT_MONTHS = parseInt(process.env.HISTORICAL_REFRESH_RECENT_MONTHS ?? "2", 10);
const STARS_MIN = parseInt(process.env.HISTORICAL_STARS_MIN ?? "500", 10);
const PER_WINDOW_CAP = parseInt(process.env.HISTORICAL_PER_WINDOW_CAP ?? "15", 10);
const MAX_LANGS = parseInt(process.env.HISTORICAL_MAX_LANGS ?? "5", 10);
const REQUEST_SPACING_MS = parseInt(process.env.HISTORICAL_REQUEST_SPACING_MS ?? "2200", 10);

const FALLBACK_LANGS = ["TypeScript", "Python", "Rust", "Go"];

function monthKey(d: Date): { start: string; end: string } {
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

function monthsAgo(n: number): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1));
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export const historicalSearchFetcher: Fetcher = {
  name: "historical-search",
  async run(ctx?: FetcherContext): Promise<FetchedCandidate[]> {
    const userId = ctx?.userId;
    if (!userId) {
      console.log("[historical-search] no userId in context, skipping");
      return [];
    }

    const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");
    if (!ghToken) {
      console.log("[historical-search] no GitHub token; skipping");
      return [];
    }

    const detected = (ctx?.detectedLanguages ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const langs = (detected.length > 0 ? detected : FALLBACK_LANGS).slice(0, MAX_LANGS);

    const seenAny = await db
      .select({ id: schema.candidates.id })
      .from(schema.candidates)
      .where(and(
        eq(schema.candidates.userId, userId),
        like(schema.candidates.source, "historical-search:%"),
      ))
      .limit(1)
      .get();
    const isFirstRun = !seenAny;
    const monthsToFetch = isFirstRun ? WINDOWS_MONTHS : REFRESH_RECENT_MONTHS;
    console.log(
      `[historical-search] user=${userId} ${isFirstRun ? "first-run" : "refresh"} — walking ${monthsToFetch} months × ${langs.length} langs (${langs.join(",")})`,
    );

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "replen/0.1",
      Authorization: `Bearer ${ghToken}`,
    };

    const out: FetchedCandidate[] = [];
    const seen = new Set<string>();

    for (const lang of langs) {
      let langKept = 0;
      for (let m = 0; m < monthsToFetch; m++) {
        const windowDate = monthsAgo(m);
        const { start, end } = monthKey(windowDate);
        const q = `language:"${lang}" stars:>=${STARS_MIN} created:${start}..${end}`;
        const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_WINDOW_CAP}`;

        let items: Array<Record<string, unknown>> = [];
        try {
          const res = await fetch(url, { headers });
          if (res.status === 403) {
            console.warn(`[historical-search] 403 from GitHub on ${lang}/${start} — assuming rate-limited, stopping run`);
            return out;
          }
          if (!res.ok) {
            const body = await res.text().catch(() => "");
            console.warn(`[historical-search] ${lang} ${start}: HTTP ${res.status} ${body.slice(0, 160)}`);
            await sleep(REQUEST_SPACING_MS);
            continue;
          }
          const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
          items = json.items ?? [];
        } catch (e) {
          console.warn(`[historical-search] ${lang} ${start}: fetch failed`, e);
          await sleep(REQUEST_SPACING_MS);
          continue;
        }

        for (const item of items) {
          const fullName = String(item.full_name ?? "");
          const [owner, name] = fullName.split("/");
          if (!owner || !name) continue;
          if (seen.has(fullName)) continue;
          seen.add(fullName);

          const stars = typeof item.stargazers_count === "number" ? item.stargazers_count : null;
          const verdict = shouldSkip(owner, stars);
          if (verdict.skip) continue;
          const description = String(item.description ?? "").trim();
          const language = typeof item.language === "string" ? item.language : null;
          const topicsRaw = Array.isArray(item.topics) ? (item.topics as unknown[]).filter((t) => typeof t === "string") as string[] : [];
          const createdAt = item.created_at ? new Date(String(item.created_at)) : null;
          const pushedAt = item.pushed_at ? new Date(String(item.pushed_at)) : null;

          out.push({
            source: `historical-search:${lang}`,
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
              window: { lang, start, end },
              createdAt: createdAt?.toISOString() ?? null,
              pushedAt: pushedAt?.toISOString() ?? null,
              topics: topicsRaw,
            },
            primaryLanguage: language || lang,
            topics: topicsRaw,
            repoShape: inferRepoShape({ name, description, topics: topicsRaw }),
          });
          langKept++;
        }
        await sleep(REQUEST_SPACING_MS);
      }
      console.log(`[historical-search] ${lang}: ${langKept} kept across ${monthsToFetch} months`);
    }

    console.log(`[historical-search] user=${userId} done: ${out.length} total candidates`);
    return out;
  },
};
