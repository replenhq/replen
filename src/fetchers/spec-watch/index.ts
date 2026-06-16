import type { Fetcher, FetchedCandidate } from "../types";
import { db, schema } from "../../db/client";
import { and, eq } from "drizzle-orm";
import { readRunOrEnv } from "../../analyzer/run-context";
import { specSourcesForDeps, type SpecSource } from "./registry";
import { parseTechSummaryDeps, parseDepVersionNames } from "../stack-watch/registry";
import { fetchRecentForSource } from "./sources";

const WINDOW_DAYS = Math.max(1, parseInt(process.env.REPLEN_SPEC_WINDOW_DAYS ?? "30", 10) || 30);
const MAX_ITEMS_PER_SOURCE = Math.max(1, parseInt(process.env.REPLEN_SPEC_MAX_PER_SOURCE ?? "5", 10) || 5);

export const specWatchFetcher: Fetcher = {
  name: "spec-watch",
  async run(ctx) {
    if (!ctx?.userId) return [];
    const userId = ctx.userId;

    const projects = await db
      .select({ techSummary: schema.projectProfiles.techSummary, depVersions: schema.projectProfiles.depVersions })
      .from(schema.projectProfiles)
      .where(and(
        eq(schema.projectProfiles.userId, userId),
        eq(schema.projectProfiles.included, true),
        eq(schema.projectProfiles.active, true),
      ));

    const sources = new Map<string, SpecSource>();
    for (const p of projects) {
      const deps = new Set([...parseTechSummaryDeps(p.techSummary), ...parseDepVersionNames(p.depVersions)]);
      for (const s of specSourcesForDeps(deps)) {
        sources.set(s.id, s);
      }
    }
    if (sources.size === 0) return [];

    const ghToken = readRunOrEnv("githubToken", "GITHUB_TOKEN");
    const sinceMs = Date.now() - WINDOW_DAYS * 24 * 3600 * 1000;

    const out: FetchedCandidate[] = [];
    for (const s of sources.values()) {
      let items;
      try {
        items = await fetchRecentForSource(s, { sinceMs, ghToken, maxItems: MAX_ITEMS_PER_SOURCE });
      } catch (e) {
        console.warn(`[spec-watch] user=${userId} ${s.id} failed: ${(e as Error).message}`);
        continue;
      }
      for (const it of items) {
        out.push({
          source: `spec-watch:${s.id}`,
          sourceItemId: it.sourceItemId,
          title: it.title,
          url: it.url,
          githubUrl: it.githubUrl,
          author: s.name,
          score: null,
          postedAt: it.postedAt,
          raw: {
            kind: "spec-watch",
            specId: s.id,
            specName: s.name,
            specKind: s.kind,
            depSignals: s.depSignals,
            langSignals: s.langSignals,
            summary: it.summary,
          },
          primaryLanguage: null,
          topics: ["spec-watch", s.id, s.kind, ...s.depSignals.map((d) => d.toLowerCase()), ...s.langSignals],
        });
      }
    }
    console.log(`[spec-watch] user=${userId} ${sources.size} source(s) in scope → ${out.length} spec-change candidate(s)`);
    return out;
  },
};
