import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import {
  decryptSecret,
  decryptWithDek,
  encryptForUserWithDek,
  generateDek,
  parseV2,
  unwrapDek,
} from "./crypto";

export type SecretReason =
  | "pipeline-run"
  | "mcp-handoff"
  | "mcp-analyze"
  | "settings-view"
  | "settings-save"
  | "auto-detect"
  | "migration"
  | "redetect-languages"
  | "create-handoff"
  | "propose-docs-improvement"
  | "webhook-send"
  | "other";

async function fetchDekCiphertext(userId: number): Promise<string | null> {
  const row = await db
    .select({ dek: schema.users.dekCiphertext })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();
  return row?.dek ?? null;
}

async function getOrCreateDek(userId: number): Promise<Buffer> {
  const existing = await fetchDekCiphertext(userId);
  if (existing) return unwrapDek(existing);
  const fresh = generateDek();
  await db
    .update(schema.users)
    .set({ dekCiphertext: fresh.ciphertext })
    .where(eq(schema.users.id, userId));
  return fresh.dek;
}

const COALESCE_WINDOW_MS = 60_000;
type CoalesceKey = string;
const lastSuccessAt = new Map<CoalesceKey, number>();

async function logAccess(
  userId: number,
  column: string,
  reason: SecretReason,
  success: boolean,
  errorMessage?: string,
): Promise<void> {
  if (success) {
    const key: CoalesceKey = `${userId}|${column}|${reason}`;
    const now = Date.now();
    const last = lastSuccessAt.get(key);
    if (last !== undefined && now - last < COALESCE_WINDOW_MS) return;
    lastSuccessAt.set(key, now);
    if (lastSuccessAt.size > 1000) {
      const cutoff = now - 5 * 60_000;
      for (const [k, t] of lastSuccessAt) if (t < cutoff) lastSuccessAt.delete(k);
    }
  }
  try {
    await db.insert(schema.secretAccessLog).values({
      userId,
      column,
      reason,
      success,
      errorMessage: errorMessage ?? null,
      accessedAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[secret-access-log] write failed (userId=${userId} column=${column} reason=${reason} success=${success}):`,
      (e as Error).message
    );
  }
}

export async function readUserSecret(
  userId: number,
  column: string,
  stored: string | null | undefined,
  reason: SecretReason,
): Promise<string | null> {
  if (!stored) return null;
  try {
    if (stored.startsWith("enc:v2:")) {
      const { userId: storedUid } = parseV2(stored);
      if (storedUid !== userId) {
        throw new Error(`v2 secret belongs to user ${storedUid}, not ${userId} - refusing decrypt`);
      }
      const cipher = await fetchDekCiphertext(userId);
      if (!cipher) throw new Error(`user ${userId} has no DEK; v2 secret unreadable`);
      const dek = unwrapDek(cipher);
      const pt = decryptWithDek(stored, dek);
      await logAccess(userId, column, reason, true);
      return pt;
    }
    const pt = decryptSecret(stored);
    await logAccess(userId, column, reason, true);
    return pt;
  } catch (e) {
    await logAccess(userId, column, reason, false, (e as Error).message);
    throw e;
  }
}

export async function writeUserSecret(userId: number, plaintext: string | null | undefined): Promise<string | null> {
  if (!plaintext) return null;
  const dek = await getOrCreateDek(userId);
  return encryptForUserWithDek(userId, dek, plaintext);
}

export function decryptSecretSync(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (stored.startsWith("enc:v2:")) {
    throw new Error("decryptSecretSync cannot read v2 ciphertext - use readUserSecret(userId, ...)");
  }
  return decryptSecret(stored);
}
