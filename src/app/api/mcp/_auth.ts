import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import { hashIngestToken } from "@/lib/crypto";

export type McpAuth = {
  userId: number;
  settings: typeof schema.userSettings.$inferSelect;
};

export async function authenticate(req: Request): Promise<McpAuth | null> {
  const token = req.headers.get("x-digest-token") ?? req.headers.get("x-ingest-token");
  if (!token) return null;
  const hash = hashIngestToken(token);
  const settings = await db
    .select()
    .from(schema.userSettings)
    .where(eq(schema.userSettings.ingestTokenHash, hash))
    .get();
  if (!settings) return null;
  return { userId: settings.userId, settings };
}

export const corsHeaders: Record<string, string> = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-digest-token, x-ingest-token",
  "access-control-max-age": "86400",
  vary: "Origin",
};
