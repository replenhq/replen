import { lt } from "drizzle-orm";
import { db, schema } from "@/db/client";

export type EventKind =
  | "fetch_start"
  | "fetch_done"
  | "scan"
  | "skip"
  | "triage_skip"
  | "reason"
  | "score"
  | "match"
  | "error";

export async function prunePipelineEvents(days = 30): Promise<number> {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const res = await db.delete(schema.pipelineEvents).where(lt(schema.pipelineEvents.createdAt, cutoff));
  return (res as { rowsAffected?: number }).rowsAffected ?? 0;
}

export async function pruneOldCandidates(days = Number(process.env.REPLEN_CANDIDATE_RETENTION_DAYS ?? 365)): Promise<number> {
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const res = await db.delete(schema.candidates).where(lt(schema.candidates.fetchedAt, cutoff));
  return (res as { rowsAffected?: number }).rowsAffected ?? 0;
}

export function recordEvent(
  runId: number,
  userId: number,
  kind: EventKind,
  message: string
): Promise<void> {
  return db
    .insert(schema.pipelineEvents)
    .values({ runId, userId, kind, message })
    .then(() => undefined, (e) => {
      console.warn(`[events] write failed (${kind}: ${message})`, e);
    });
}
