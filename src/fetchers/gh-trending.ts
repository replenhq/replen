import * as cheerio from "cheerio";
import type { Fetcher, FetchedCandidate, FetcherContext } from "./types";
import { shouldSkip } from "./big-co";
import { inferRepoShape } from "./repo-shape";

const LANG_SLUG_OVERRIDES: Record<string, string> = {
  "C++": "c++",
  "C#": "c%23",
  "F#": "f%23",
  "Objective-C": "objective-c",
  "Vim Script": "vim-script",
  "Vim script": "vim-script",
  "Jupyter Notebook": "jupyter-notebook",
  "Shell": "shell",
};
function langToSlug(lang: string): string {
  return LANG_SLUG_OVERRIDES[lang] ?? lang.toLowerCase().replace(/\s+/g, "-");
}

const FALLBACK_LANGS = ["typescript", "python", "rust", "go"];
const PER_LANG_CAP = parseInt(process.env.GH_TRENDING_PER_LANG ?? "8", 10);
const MAX_LANGS = 5;
const WINDOWS = ["daily", "weekly", "monthly"] as const;

export const ghTrendingFetcher: Fetcher = {
  name: "gh-trending",
  async run(ctx?: FetcherContext) {
    const detected = (ctx?.detectedLanguages ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map(langToSlug);
    const langSet = new Set<string>(["", ...(detected.length > 0 ? detected : FALLBACK_LANGS)]);
    const langs = [...langSet].slice(0, MAX_LANGS + 1);
    console.log(`[gh-trending] slices: ${langs.map((l) => l || "all").join(",")}`);

    const out: FetchedCandidate[] = [];
    for (const lang of langs) {
      const perWindow = await Promise.all(
        WINDOWS.map(async (since) => {
          const url = `https://github.com/trending/${lang}?since=${since}`;
          const res = await fetch(url, { headers: { "user-agent": "replen/0.1" } });
          if (!res.ok) {
            console.warn(`[gh-trending] ${lang || "all"}/${since} -> ${res.status}`);
            return [] as Array<{ owner: string; name: string; desc: string; stars: number | null }>;
          }
          const html = await res.text();
          const $ = cheerio.load(html);
          const rows: Array<{ owner: string; name: string; desc: string; stars: number | null }> = [];
          $("article.Box-row").each((_, el) => {
            const repoPath = $(el).find("h2 a").attr("href")?.trim();
            if (!repoPath) return;
            const [, owner, name] = repoPath.split("/");
            if (!owner || !name) return;
            const desc = $(el).find("p").first().text().trim();
            const starsText = $(el).find("a.Link--muted").first().text().trim();
            const stars = parseInt(starsText.replace(/[^\d]/g, ""), 10) || null;
            rows.push({ owner, name, desc, stars });
          });
          return rows;
        }),
      );

      type Entry = { owner: string; name: string; desc: string; stars: number | null; windows: Set<string> };
      const byKey = new Map<string, Entry>();
      WINDOWS.forEach((since, idx) => {
        for (const r of perWindow[idx]) {
          const key = `${r.owner}/${r.name}`;
          const existing = byKey.get(key);
          if (existing) {
            existing.windows.add(since);
          } else {
            byKey.set(key, { ...r, windows: new Set([since]) });
          }
        }
      });

      const scored: Array<{ entry: Entry; score: number }> = [];
      for (const entry of byKey.values()) {
        const verdict = shouldSkip(entry.owner, entry.stars);
        if (verdict.skip) {
          console.log(`[gh-trending] skip ${entry.owner}/${entry.name}: ${verdict.reason}`);
          continue;
        }
        const hasD = entry.windows.has("daily");
        const hasW = entry.windows.has("weekly");
        const hasM = entry.windows.has("monthly");
        let score = 0;
        if (hasD && hasW && hasM) score = 4;
        else if (hasW && hasM) score = 3;
        else if (hasM) score = 2;
        else if (hasW) score = 2;
        else if (hasD) score = 1;
        scored.push({ entry, score });
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.entry.stars ?? 0) - (a.entry.stars ?? 0);
      });

      const picked = scored.slice(0, PER_LANG_CAP);
      for (const { entry, score } of picked) {
        out.push({
          source: lang ? `gh-trending:${lang}` : "gh-trending:all",
          sourceItemId: `${entry.owner}/${entry.name}`,
          title: `${entry.owner}/${entry.name} - ${entry.desc}`,
          url: `https://github.com/${entry.owner}/${entry.name}`,
          githubUrl: `https://github.com/${entry.owner}/${entry.name}`,
          author: entry.owner,
          score: entry.stars,
          postedAt: new Date(),
          raw: {
            owner: entry.owner,
            name: entry.name,
            desc: entry.desc,
            stars: entry.stars,
            lang,
            windows: [...entry.windows].sort(),
            membershipScore: score,
          },
          primaryLanguage: lang || null,
          topics: null,
          repoShape: inferRepoShape({ name: entry.name, description: entry.desc }),
        });
      }
      console.log(
        `[gh-trending] ${lang || "all"}: ${byKey.size} unique across ${WINDOWS.length} windows, kept top ${picked.length}`,
      );
    }
    return out;
  },
};
