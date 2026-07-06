import { sql } from "drizzle-orm";
import { db, schema } from "../db/client";

export const repoCiMatch = (owner: string, name: string) =>
  sql`lower(${schema.repos.owner}) = lower(${owner}) and lower(${schema.repos.name}) = lower(${name})`;

export async function resolveOrCreateRepoId(owner: string, name: string): Promise<number> {
  const existing = await db
    .select({ id: schema.repos.id })
    .from(schema.repos)
    .where(repoCiMatch(owner, name))
    .get();
  if (existing) return existing.id;

  const cat = await db
    .select()
    .from(schema.catalogueRepos)
    .where(sql`LOWER(${schema.catalogueRepos.fullName}) = ${`${owner}/${name}`.toLowerCase()}`)
    .get();
  const now = new Date();
  const inserted = await db
    .insert(schema.repos)
    .values({
      owner, name,
      url: cat?.url ?? `https://github.com/${owner}/${name}`,
      description: cat?.description ?? null,
      stars: cat?.stars ?? null,
      license: cat?.license ?? null,
      primaryLanguage: cat?.primaryLanguage ?? null,
      firstSeenAt: now, lastSeenAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.repos.id })
    .get();
  if (inserted?.id) return inserted.id;

  const row = await db
    .select({ id: schema.repos.id })
    .from(schema.repos)
    .where(repoCiMatch(owner, name))
    .get();
  if (!row) throw new Error(`could not resolve repo ${owner}/${name}`);
  return row.id;
}
