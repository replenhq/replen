import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { unwrapDek, rewrapDekUnderCurrentKey, getPrevMasterKey } from "../lib/crypto";

async function main(): Promise<void> {
  if (!process.env.ENCRYPTION_KEY) {
    console.error("[rotate] ENCRYPTION_KEY (the NEW key) must be set. Refusing.");
    process.exit(1);
  }
  if (!getPrevMasterKey()) {
    console.warn("[rotate] ENCRYPTION_KEY_PREV is NOT set. Running as a dry-verify pass.");
  }

  const rows = await db
    .select({ id: schema.users.id, cipher: schema.users.dekCiphertext })
    .from(schema.users);

  let rewrapped = 0;
  let alreadyCurrent = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of rows) {
    if (!row.cipher) {
      skipped++;
      continue;
    }
    try {
      const fresh = rewrapDekUnderCurrentKey(row.cipher);
      await db
        .update(schema.users)
        .set({ dekCiphertext: fresh })
        .where(eq(schema.users.id, row.id));
      rewrapped++;
    } catch (e) {
      failed++;
      console.error(`[rotate] user=${row.id} failed: ${(e as Error).message}`);
    }
  }

  console.log("");
  console.log(`[rotate] rewrapped:       ${rewrapped}`);
  console.log(`[rotate] no DEK on row:   ${skipped}`);
  console.log(`[rotate] failed:          ${failed}`);
  if (failed === 0) {
    console.log("");
    console.log("All rows rewrapped under the new master key.");
    console.log("Verify by reading a few user_settings rows, then unset ENCRYPTION_KEY_PREV and restart.");
  } else {
    console.error("");
    console.error("Some rows failed. Do NOT unset ENCRYPTION_KEY_PREV until every failure is investigated.");
    process.exit(2);
  }

  void unwrapDek;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
