import { db, schema } from "../db/client";
import { and, eq, isNull, lt } from "drizzle-orm";

export async function archiveOldHiddenForAllUsers(days: number = 90): Promise<{ archived: number; users: number }> {
  const cutoff = new Date(Date.now() - days * 86400_000);
  const users = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.status, "active"));
  let total = 0;
  for (const u of users) {
    const res = await db
      .update(schema.matches)
      .set({ archivedAt: new Date() })
      .where(and(
        eq(schema.matches.userId, u.id),
        eq(schema.matches.userStatus, "hidden"),
        lt(schema.matches.createdAt, cutoff),
        isNull(schema.matches.archivedAt),
      ));
    const r = res as { rowsAffected?: number; changes?: number };
    total += r.rowsAffected ?? r.changes ?? 0;
  }
  return { archived: total, users: users.length };
}
