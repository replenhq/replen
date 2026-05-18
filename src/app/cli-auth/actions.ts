"use server";

import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import { requireUser } from "@/lib/auth/current-user";
import { randomBytes } from "crypto";
import { hashIngestToken } from "@/lib/crypto";
import { issueCliAuthCode } from "@/lib/cli-auth-codes";

export type AuthorizeResult =
  | { ok: true; callback: string }
  | { ok: false; error: string };

export async function authorizeCli(port: number, state: string): Promise<AuthorizeResult> {
  const u = await requireUser();

  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: "Invalid port" };
  }
  if (!/^[a-f0-9]{32,128}$/i.test(state)) {
    return { ok: false, error: "Invalid state" };
  }

  const token = "ing_" + randomBytes(24).toString("base64url");
  const hash = hashIngestToken(token);

  const existing = await db
    .select({ id: schema.userSettings.id })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, u.id))
    .get();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 90 * 24 * 3600 * 1000);
  if (existing) {
    await db
      .update(schema.userSettings)
      .set({
        ingestTokenHash: hash,
        ingestToken: null,
        ingestTokenExpiresAt: expiresAt,
        ingestTokenLastUsedAt: null,
        updatedAt: now,
      })
      .where(eq(schema.userSettings.userId, u.id));
  } else {
    await db.insert(schema.userSettings).values({
      userId: u.id,
      ingestTokenHash: hash,
      ingestToken: null,
      ingestTokenExpiresAt: expiresAt,
      ingestTokenLastUsedAt: null,
      updatedAt: now,
    });
  }

  const base = process.env.PUBLIC_BASE_URL || "https://app.replen.dev";
  const code = issueCliAuthCode(u.id, token, base, state);
  const cb = new URL(`http://127.0.0.1:${port}/callback`);
  cb.searchParams.set("code", code);
  cb.searchParams.set("state", state);
  return { ok: true, callback: cb.toString() };
}
