import { db, schema } from "@/db/client";
import { and, eq } from "drizzle-orm";
import { groundedFileTargets, type CodeTarget } from "@/projects/immersion";
import { resolveImmersionTier, type ImmersionTier } from "@/lib/immersion-tier";
import type { CapabilitySpec } from "@/projects/modality";
import type { ProjectSummary } from "@/projects/summarize";

export type ProjectRow = typeof schema.projectProfiles.$inferSelect;

export type ImmersionRequest = { githubFullName?: unknown; slug?: unknown };

export async function resolveProject(userId: number, body: ImmersionRequest): Promise<ProjectRow | null> {
  const gfn = typeof body.githubFullName === "string" ? body.githubFullName.trim() : "";
  const slug = typeof body.slug === "string" ? body.slug.trim() : "";
  if (!gfn && !slug) return null;

  const rows = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(eq(schema.projectProfiles.userId, userId), eq(schema.projectProfiles.active, true)));
  const byGfn = gfn ? rows.find((r) => (r.githubFullName ?? "").toLowerCase() === gfn.toLowerCase()) : undefined;
  if (byGfn) return byGfn;
  return (slug ? rows.find((r) => r.slug === slug) : undefined) ?? null;
}

export function effectiveTier(accountTier: string | null | undefined, project: ProjectRow): ImmersionTier {
  return resolveImmersionTier({ accountTier, repoTier: project.immersionTier });
}

export function targetsFor(project: ProjectRow): CodeTarget[] {
  let summary: ProjectSummary | null = null;
  if (project.summaryJson) {
    try { summary = JSON.parse(project.summaryJson) as ProjectSummary; } catch { }
  }
  const specs: CapabilitySpec[] = (summary?.capabilities ?? []).filter((c) => c?.paths?.length);
  return groundedFileTargets(specs);
}
