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
