import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";

export async function autoDetectAndStoreRepos(userId: number, token: string): Promise<{ filled: number; created: number; total: number; languages: string[] }> {
  if (!token) return { filled: 0, created: 0, total: 0, languages: [] };

  type Repo = { full_name: string; name: string; description: string | null; language: string | null; fork: boolean; archived: boolean; size: number };
  const repos: Repo[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`https://api.github.com/user/repos?per_page=100&page=${page}&sort=updated`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "replen",
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub /user/repos → ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const batch = (await res.json()) as Repo[];
    repos.push(...batch);
    if (batch.length < 100) break;
  }

  const existing = await db
    .select()
    .from(schema.projectProfiles)
    .where(eq(schema.projectProfiles.userId, userId));
  const existingBySlug = new Map(existing.map((p) => [p.slug.toLowerCase(), p]));
  const existingByFullName = new Map(
    existing.filter((p) => p.githubFullName).map((p) => [p.githubFullName!.toLowerCase(), p]),
  );

  let filled = 0;
  for (const p of existing) {
    if (p.githubFullName) continue;
    const matches = repos.filter((r) => r.name.toLowerCase() === p.slug.toLowerCase());
    if (matches.length !== 1) continue;
    await db
      .update(schema.projectProfiles)
      .set({ githubFullName: matches[0].full_name })
      .where(and(eq(schema.projectProfiles.id, p.id), eq(schema.projectProfiles.userId, userId)));
    filled++;
  }

  let created = 0;
  for (const r of repos) {
    if (r.fork || r.archived) continue;
    const slug = r.name.toLowerCase();
    if (existingBySlug.has(slug)) continue;
    if (existingByFullName.has(r.full_name.toLowerCase())) continue;
    await db.insert(schema.projectProfiles).values({
      userId,
      slug,
      name: r.name,
      path: r.full_name,
      githubFullName: r.full_name,
      profileHash: "pending",
      active: true,
      included: true,
      sensitivity: "low",
      llmProvider: "auto",
      updatedAt: new Date(),
    });
    created++;
  }

  const IGNORE = new Set(["Makefile", "Dockerfile", "Shell", "Batchfile", "PowerShell", "PLSQL", "TSQL", "PLpgSQL", "HCL", "Roff", "TeX", "HTML", "CSS", "SCSS", "Less", "MDX"]);
  const tally = new Map<string, number>();
  for (const r of repos) {
    if (r.fork || r.archived || !r.language) continue;
    if (IGNORE.has(r.language)) continue;
    tally.set(r.language, (tally.get(r.language) ?? 0) + 1);
  }
  const languages = [...tally.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([k]) => k);
  if (languages.length > 0) {
    const existingSettings = await db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get();
    const csv = languages.join(",");
    if (existingSettings) {
      await db.update(schema.userSettings).set({ detectedLanguages: csv, updatedAt: new Date() }).where(eq(schema.userSettings.userId, userId));
    } else {
      await db.insert(schema.userSettings).values({ userId, detectedLanguages: csv, updatedAt: new Date() });
    }
  }

  const totalAfter = existing.length + created;
  console.log(`[github-repo-detect] user=${userId} filled=${filled}/${existing.length} created=${created} total=${totalAfter} languages=${languages.join(",")}`);
  return { filled, created, total: totalAfter, languages };
}
