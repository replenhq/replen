import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as schema from "./schema";

const dbPath = process.env.DIGEST_DB_PATH ?? "./data/digest.sqlite";
const absPath = resolve(dbPath);
mkdirSync(dirname(absPath), { recursive: true });

const client = createClient({ url: `file:${absPath}` });
await client.execute("PRAGMA busy_timeout = 8000");
await client.execute("PRAGMA journal_mode = WAL");
export const db = drizzle(client, { schema });
export { schema };

await client.execute({
  sql: `UPDATE digest_runs
        SET finished_at = strftime('%s','now'),
            error_log = COALESCE(error_log, 'reaped on startup — previous process died before completion')
        WHERE finished_at IS NULL
          AND started_at < strftime('%s','now') - 1800`,
  args: [],
}).catch((e) => console.error("[db] orphan reaper failed:", e));
