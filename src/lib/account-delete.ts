import { sql } from "drizzle-orm";
import { db } from "@/db/client";

export async function deleteUserAndAllData(userId: number): Promise<void> {
  const rows = await db.all<{ name: string }>(sql`
    SELECT m.name AS name FROM sqlite_master m
    WHERE m.type = 'table'
      AND m.name NOT LIKE 'sqlite_%'
      AND m.name NOT LIKE '__drizzle%'
      AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) c WHERE c.name = 'user_id')
    ORDER BY m.name
  `);

  await db.run(sql`PRAGMA foreign_keys=OFF`);
  try {
    await db.transaction(async (tx) => {
      for (const { name } of rows) {
        await tx.run(sql`DELETE FROM ${sql.identifier(name)} WHERE user_id = ${userId}`);
      }
      await tx.run(sql`UPDATE curated_sources SET added_by_user_id = NULL WHERE added_by_user_id = ${userId}`);
      await tx.run(sql`UPDATE proposed_sources SET reviewed_by_user_id = NULL WHERE reviewed_by_user_id = ${userId}`);
      await tx.run(sql`DELETE FROM users WHERE id = ${userId}`);
    });
  } finally {
    await db.run(sql`PRAGMA foreign_keys=ON`);
  }
}
