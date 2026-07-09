import { db, schema } from "@/db/client";
import { desc } from "drizzle-orm";

export type AdminAuditInput = {
  actorId: number;
  actorEmail: string;
  action: string;
  targetType?: "user" | "source" | "account" | null;
  targetId?: number | null;
  targetLabel?: string | null;
  meta?: Record<string, unknown> | null;
};

export async function recordAdminAction(input: AdminAuditInput): Promise<void> {
  try {
    await db.insert(schema.adminAudit).values({
      actorUserId: input.actorId,
      actorEmail: input.actorEmail,
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      targetLabel: input.targetLabel ?? null,
      meta: input.meta ? JSON.stringify(input.meta) : null,
      createdAt: new Date(),
    });
  } catch (e) {
    console.error(`[admin audit] failed to record ${input.action}`, e);
  }
}

export type AdminAuditRow = typeof schema.adminAudit.$inferSelect;

export async function recentAdminActions(limit = 200): Promise<AdminAuditRow[]> {
  return db.select().from(schema.adminAudit).orderBy(desc(schema.adminAudit.createdAt)).limit(limit);
}
