import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";

export async function testUserIds(): Promise<Set<number>> {
  const rows = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.role, "test"));
  return new Set(rows.map((r) => r.id));
}
