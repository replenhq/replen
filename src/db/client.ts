import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { mkdirSync, chmodSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import * as schema from "./schema";
import {
  assertEncryptionKeyForBoot,
  decryptSecret,
  encryptForUserWithDek,
  generateDek,
  unwrapDek,
} from "../lib/crypto";

assertEncryptionKeyForBoot();

const dbPath = process.env.DIGEST_DB_PATH ?? "./data/digest.sqlite";
const absPath = resolve(dbPath);
mkdirSync(dirname(absPath), { recursive: true });

const client = createClient({ url: `file:${absPath}` });
if (existsSync(absPath)) {
  try { chmodSync(absPath, 0o600); } catch (e) {
    console.warn(`[db] chmod 0600 on ${absPath} failed: ${(e as Error).message}`);
  }
}
await client.execute("PRAGMA busy_timeout = 8000");
await client.execute("PRAGMA journal_mode = WAL");
export const db = drizzle(client, { schema });
export { schema };

await client.execute({
  sql: `UPDATE digest_runs
        SET finished_at = strftime('%s','now'),
            error_log = COALESCE(error_log, 'reaped on startup - previous process died before completion')
        WHERE finished_at IS NULL
          AND started_at < strftime('%s','now') - 1800`,
  args: [],
}).catch((e) => console.error("[db] orphan reaper failed:", e));

await client.execute({
  sql: `SELECT id, ingest_token FROM user_settings
        WHERE ingest_token IS NOT NULL AND ingest_token_hash IS NULL`,
  args: [],
}).then(async (rs) => {
  for (const row of rs.rows as unknown as Array<{ id: number; ingest_token: string }>) {
    const hash = createHash("sha256").update(row.ingest_token).digest("hex");
    await client.execute({
      sql: `UPDATE user_settings SET ingest_token_hash = ?, ingest_token = NULL WHERE id = ?`,
      args: [hash, row.id],
    });
    console.log(`[db] migrated ingest_token → hash for user_settings.id=${row.id}`);
  }
}).catch((e) => console.error("[db] ingest-token hash backfill failed:", e));

if (process.env.ENCRYPTION_KEY) {
  await rewrapV1Secrets().catch((e) => console.error("[db] v1→v2 rewrap failed:", (e as Error).message));
}

async function rewrapV1Secrets(): Promise<void> {
  const rs = await client.execute({
    sql: `SELECT id, user_id, github_token, github_write_token, deepseek_api_key, anthropic_api_key, webhook_url
          FROM user_settings`,
    args: [],
  });
  if (rs.rows.length === 0) return;

  const dekCache = new Map<number, Buffer>();
  async function dekFor(userId: number): Promise<Buffer> {
    const cached = dekCache.get(userId);
    if (cached) return cached;
    const userRow = await client.execute({
      sql: `SELECT dek_ciphertext FROM users WHERE id = ?`,
      args: [userId],
    });
    const cipher = (userRow.rows[0] as unknown as { dek_ciphertext: string | null } | undefined)?.dek_ciphertext;
    let dek: Buffer;
    if (cipher) {
      dek = unwrapDek(cipher);
    } else {
      const fresh = generateDek();
      await client.execute({
        sql: `UPDATE users SET dek_ciphertext = ? WHERE id = ?`,
        args: [fresh.ciphertext, userId],
      });
      dek = fresh.dek;
      console.log(`[db] minted DEK for user ${userId}`);
    }
    dekCache.set(userId, dek);
    return dek;
  }

  const COLUMNS: Array<["github_token" | "github_write_token" | "deepseek_api_key" | "anthropic_api_key" | "webhook_url", string]> = [
    ["github_token", "githubToken"],
    ["github_write_token", "githubToken"],
    ["deepseek_api_key", "deepseekApiKey"],
    ["anthropic_api_key", "anthropicApiKey"],
    ["webhook_url", "webhookUrl"],
  ];

  for (const r of rs.rows as unknown as Array<{
    id: number; user_id: number;
    github_token: string | null; github_write_token: string | null;
    deepseek_api_key: string | null; anthropic_api_key: string | null;
    webhook_url: string | null;
  }>) {
    const updates: Record<string, string> = {};
    for (const [col] of COLUMNS) {
      const v = r[col];
      if (!v || v.startsWith("enc:v2:")) continue;
      try {
        const pt = decryptSecret(v);
        if (!pt) continue;
        const dek = await dekFor(r.user_id);
        updates[col] = encryptForUserWithDek(r.user_id, dek, pt);
      } catch (e) {
        console.warn(`[db] rewrap skip user_settings.id=${r.id} col=${col}: ${(e as Error).message}`);
      }
    }
    if (Object.keys(updates).length === 0) continue;
    const setClause = Object.keys(updates).map((k) => `${k} = ?`).join(", ");
    const args = [...Object.values(updates), r.id];
    await client.execute({
      sql: `UPDATE user_settings SET ${setClause} WHERE id = ?`,
      args,
    });
    console.log(`[db] rewrap user_settings.id=${r.id} cols=${Object.keys(updates).join(",")}`);
  }
}
