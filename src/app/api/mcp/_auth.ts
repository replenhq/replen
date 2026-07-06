import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import { hashIngestToken } from "@/lib/crypto";
import { isDemoUser } from "@/lib/auth/demo-mode";

export type McpAuth = {
  userId: number;
  settings: typeof schema.userSettings.$inferSelect;
};

export async function authenticate(req: Request): Promise<McpAuth | null> {
  const token = req.headers.get("x-digest-token") ?? req.headers.get("x-ingest-token");
  if (!token) return null;
  const hash = hashIngestToken(token);
  const row = await db
    .select({ settings: schema.userSettings, status: schema.users.status, email: schema.users.email })
    .from(schema.userSettings)
    .innerJoin(schema.users, eq(schema.users.id, schema.userSettings.userId))
    .where(eq(schema.userSettings.ingestTokenHash, hash))
    .get();
  if (!row) return null;
  if (row.status !== "active") return null;
  if (isDemoUser({ email: row.email })) return null;
  const expiresAt = row.settings.ingestTokenExpiresAt;
  if (expiresAt && +expiresAt < Date.now()) return null;
  void db
    .update(schema.userSettings)
    .set({ ingestTokenLastUsedAt: new Date() })
    .where(eq(schema.userSettings.id, row.settings.id))
    .catch((e) => console.warn(`[_auth] last-used stamp failed: ${(e as Error).message}`));
  return { userId: row.settings.userId, settings: row.settings };
}

export const corsHeaders: Record<string, string> = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-digest-token, x-ingest-token",
  "access-control-max-age": "86400",
  vary: "Origin",
};
