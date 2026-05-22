import { db, schema } from "../db/client";
import { and, eq, ne, isNull, inArray } from "drizzle-orm";
import { checkEligibility, type EligibilityInput } from "../analyzer/eligibility";
import { getKnownDeps } from "../analyzer/known-deps";
import { readUserSecret } from "../lib/user-secrets";
import type { RepoShape } from "../fetchers/repo-shape";

export async function retroCleanForUser(userId: number): Promise<{ scanned: number; hidden: number; byReason: Record<string, number> }> {
  const matchRows = await db
    .select({
      matchId: schema.matches.id,
      repoId: schema.matches.repoId,
      relevance: schema.matches.relevance,
      relevanceScore: schema.matches.relevanceScore,
      userStatus: schema.matches.userStatus,
      sourceKind: schema.matches.sourceKind,
      repoUrl: schema.repos.url,
      repoOwner: schema.repos.owner,
      repoName: schema.repos.name,
      repoPrimaryLanguage: schema.repos.primaryLanguage,
      repoCreatedAt: schema.repos.createdAt,
      repoStars: schema.repos.stars,
    })
    .from(schema.matches)
    .innerJoin(schema.repos, eq(schema.matches.repoId, schema.repos.id))
    .where(and(
      eq(schema.matches.userId, userId),
      ne(schema.matches.userStatus, "hidden"),
      isNull(schema.matches.archivedAt),
    ));

  if (matchRows.length === 0) {
    console.log(`[retro-clean] user=${userId} no matches to scan`);
    return { scanned: 0, hidden: 0, byReason: {} };
  }

  const settings = await db
    .select({ detectedLanguages: schema.userSettings.detectedLanguages, githubToken: schema.userSettings.githubToken })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .get();
  let ghToken: string | null = null;
  if (settings?.githubToken) {
    try { ghToken = await readUserSecret(userId, "github_token", settings.githubToken, "migration"); }
    catch { ghToken = null; }
  }
  const knownDeps = await getKnownDeps(userId, ghToken).catch(() => new Set<string>());
  const ctx = {
    detectedLanguages: settings?.detectedLanguages ?? null,
    knownDeps,
  };

  const repoUrls = [...new Set(matchRows.map((r) => r.repoUrl))];
  const candidateRows = repoUrls.length === 0 ? [] : await db
    .select({
      githubUrl: schema.candidates.githubUrl,
      primaryLanguage: schema.candidates.primaryLanguage,
      repoShape: schema.candidates.repoShape,
      postedAt: schema.candidates.postedAt,
      score: schema.candidates.score,
      source: schema.candidates.source,
      fetchedAt: schema.candidates.fetchedAt,
    })
    .from(schema.candidates)
    .where(and(
      eq(schema.candidates.userId, userId),
      inArray(schema.candidates.githubUrl, repoUrls),
    ));
  const latestCandByUrl = new Map<string, typeof candidateRows[number]>();
  for (const c of candidateRows) {
    if (!c.githubUrl) continue;
    const prev = latestCandByUrl.get(c.githubUrl);
    if (!prev || (c.fetchedAt && (!prev.fetchedAt || c.fetchedAt > prev.fetchedAt))) {
      latestCandByUrl.set(c.githubUrl, c);
    }
  }

  const toHide: number[] = [];
  const byReason: Record<string, number> = {};
  for (const m of matchRows) {
    const cand = latestCandByUrl.get(m.repoUrl);
    const input: EligibilityInput = {
      primaryLanguage: cand?.primaryLanguage ?? m.repoPrimaryLanguage ?? null,
      repoShape: (cand?.repoShape as RepoShape | null) ?? null,
      postedAt: cand?.postedAt ?? m.repoCreatedAt ?? null,
      score: cand?.score ?? m.repoStars ?? null,
      source: cand?.source ?? m.sourceKind ?? "unknown",
      owner: m.repoOwner,
      name: m.repoName,
    };
    const verdict = checkEligibility(input, ctx);
    if (!verdict.eligible) {
      toHide.push(m.matchId);
      byReason[verdict.reason] = (byReason[verdict.reason] ?? 0) + 1;
    }
  }

  if (toHide.length === 0) {
    console.log(`[retro-clean] user=${userId} scanned=${matchRows.length} hidden=0 (all matches pass current eligibility)`);
    return { scanned: matchRows.length, hidden: 0, byReason: {} };
  }

  await db
    .update(schema.matches)
    .set({ userStatus: "hidden" })
    .where(and(
      eq(schema.matches.userId, userId),
      inArray(schema.matches.id, toHide),
    ));

  const reasonSummary = Object.entries(byReason)
    .sort((a, b) => b[1] - a[1])
    .map(([r, n]) => `${n}× ${r}`)
    .join(", ");
  console.log(`[retro-clean] user=${userId} scanned=${matchRows.length} hidden=${toHide.length} (${reasonSummary})`);
  return { scanned: matchRows.length, hidden: toHide.length, byReason };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cliUserId = process.argv[2] ? Number(process.argv[2]) : null;
  if (cliUserId !== null && Number.isFinite(cliUserId)) {
    await retroCleanForUser(cliUserId);
  } else {
    const users = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.status, "active"));
    for (const u of users) await retroCleanForUser(u.id);
  }
  process.exit(0);
}
