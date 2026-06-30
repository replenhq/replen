"use server";

import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { requireWritableUser } from "@/lib/auth/demo-mode";
import { resolveOrCreateRepoId } from "@/lib/resolve-repo";
import { buildUserGraph } from "@/graph/build";
import { revalidatePath } from "next/cache";

const VERDICTS = new Set(["adopt", "port", "cherry-pick", "clean-room", "upgrade", "skip"]);

export async function setCartVerdict(
  repoFullName: string,
  verdict: string,
  projectSlug: string | null,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireWritableUser();
  if (!VERDICTS.has(verdict)) return { ok: false, error: "invalid verdict" };
  const m = /^([^/]+)\/([^/]+)$/.exec(repoFullName.trim());
  if (!m) return { ok: false, error: "bad repo name" };

  const repoId = await resolveOrCreateRepoId(m[1], m[2]);
  if (!projectSlug) return { ok: false, error: "no project context" };
  const proj = await db
    .select({ id: schema.projectProfiles.id })
    .from(schema.projectProfiles)
    .where(and(eq(schema.projectProfiles.slug, projectSlug), eq(schema.projectProfiles.userId, user.id)))
    .get();
  if (!proj) return { ok: false, error: "project not found" };

  const prior = await db
    .select({ score: schema.triageEvents.score })
    .from(schema.triageEvents)
    .where(and(
      eq(schema.triageEvents.userId, user.id),
      eq(schema.triageEvents.repoId, repoId),
      eq(schema.triageEvents.projectId, proj.id),
    ))
    .orderBy(desc(schema.triageEvents.createdAt))
    .get();

  await db.insert(schema.triageEvents).values({
    userId: user.id,
    repoId,
    projectId: proj.id,
    verdict,
    score: prior?.score ?? null,
    reasonCode: "other",
    oneLine: `Moved to ${verdict} on the Atlas board`,
    createdAt: new Date(),
  });

  await buildUserGraph(user.id, { force: true });
  revalidatePath("/atlas");
  return { ok: true };
}
