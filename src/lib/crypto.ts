import { createCipheriv, createDecipheriv, createHash, randomBytes, hkdfSync } from "node:crypto";

const PREFIX_V1 = "enc:v1:";
const PREFIX_V2 = "enc:v2:";
const ALGO = "aes-256-gcm";

function getMasterKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      "ENCRYPTION_KEY env var not set. Generate one: " +
      `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
    );
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(raw, "base64");
  } catch {
    throw new Error("ENCRYPTION_KEY must be base64-encoded");
  }
  if (buf.length !== 32) {
    throw new Error(`ENCRYPTION_KEY must decode to 32 bytes, got ${buf.length}`);
  }
  if (process.env.NODE_ENV === "production") {
    let allZero = true;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0) { allZero = false; break; }
    }
    if (allZero) {
      throw new Error("ENCRYPTION_KEY is the all-zero CI dummy. Generate a real key with `node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"` before running in production.");
    }
  }
  return buf;
}

export function getPrevMasterKey(): Buffer | null {
  const raw = process.env.ENCRYPTION_KEY_PREV;
  if (!raw) return null;
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) {
    throw new Error(`ENCRYPTION_KEY_PREV must decode to 32 bytes, got ${buf.length}`);
  }
  return buf;
}

function decryptWithMasterKeys(body: string): string {
  const cur = getMasterKey();
  try {
    return decryptWith(cur, body);
  } catch (eCur) {
    const prev = getPrevMasterKey();
    if (!prev) throw eCur;
    try {
      return decryptWith(prev, body);
    } catch {
      throw eCur;
    }
  }
}

export function assertEncryptionKeyForBoot(): void {
  if (process.env.NODE_ENV !== "production") return;
  try {
    getMasterKey();
  } catch (e) {
    console.error(`[crypto] FATAL: ${(e as Error).message}`);
    console.error(`[crypto] Refusing to boot in production without ENCRYPTION_KEY.`);
    process.exit(1);
  }
}

export function isEncrypted(s: string | null | undefined): boolean {
  return typeof s === "string" && (s.startsWith(PREFIX_V1) || s.startsWith(PREFIX_V2));
}

function encryptWith(key: Buffer, plaintext: string, prefix: string, header = "", aad?: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${prefix}${header}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

function decryptWith(key: Buffer, body: string, aad?: Buffer): string {
  const parts = body.split(":");
  if (parts.length !== 3) throw new Error("malformed encrypted secret");
  const [ivB64, tagB64, ctB64] = parts;
  const decipher = createDecipheriv(ALGO, key, Buffer.from(ivB64, "base64"));
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const pt = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]);
  return pt.toString("utf8");
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) return plaintext;
  return encryptWith(getMasterKey(), plaintext, PREFIX_V1);
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (stored.startsWith(PREFIX_V1)) {
    return decryptWithMasterKeys(stored.slice(PREFIX_V1.length));
  }
  if (stored.startsWith(PREFIX_V2)) {
    throw new Error("v2 ciphertext requires decryptForUser(userId, reason)");
  }
  return stored;
}

export function generateDek(): { dek: Buffer; ciphertext: string } {
  const dek = randomBytes(32);
  const ciphertext = encryptWith(getMasterKey(), dek.toString("base64"), PREFIX_V1);
  return { dek, ciphertext };
}

export function unwrapDek(stored: string): Buffer {
  if (!stored.startsWith(PREFIX_V1)) throw new Error("DEK must be v1-wrapped");
  const dekB64 = decryptWithMasterKeys(stored.slice(PREFIX_V1.length));
  const dek = Buffer.from(dekB64, "base64");
  if (dek.length !== 32) throw new Error("Unwrapped DEK must be 32 bytes");
  return dek;
}

export function rewrapDekUnderCurrentKey(stored: string): string {
  const dek = unwrapDek(stored);
  return encryptWith(getMasterKey(), dek.toString("base64"), PREFIX_V1);
}

export const DEK_GENERATION_CURRENT = 1;

export function encryptForUserWithDek(userId: number, dek: Buffer, plaintext: string): string {
  if (!plaintext) return plaintext;
  if (!Number.isInteger(userId) || userId <= 0) throw new Error("encryptForUserWithDek: bad userId");
  const header = `${userId}:g${DEK_GENERATION_CURRENT}:`;
  return encryptWith(dek, plaintext, PREFIX_V2, header, Buffer.from(`${userId}:g${DEK_GENERATION_CURRENT}`));
}

export function parseV2(stored: string): { userId: number; generation: number; body: string } {
  if (!stored.startsWith(PREFIX_V2)) throw new Error("not a v2 ciphertext");
  const tail = stored.slice(PREFIX_V2.length);
  const sep = tail.indexOf(":");
  if (sep < 1) throw new Error("malformed v2 header");
  const userId = parseInt(tail.slice(0, sep), 10);
  if (!Number.isInteger(userId) || userId <= 0) throw new Error("malformed v2 userId");
  let rest = tail.slice(sep + 1);
  let generation = 0;
  const genMatch = /^g(\d+):/.exec(rest);
  if (genMatch) {
    generation = parseInt(genMatch[1], 10);
    if (!Number.isInteger(generation) || generation < 0) throw new Error("malformed v2 generation");
    rest = rest.slice(genMatch[0].length);
  }
  return { userId, generation, body: rest };
}

export function decryptWithDek(stored: string, dek: Buffer): string {
  const { userId, generation, body } = parseV2(stored);
  const aad = Buffer.from(`${userId}:g${generation}`);
  try {
    return decryptWith(dek, body, aad);
  } catch (eAad) {
    try {
      return decryptWith(dek, body);
    } catch {
      throw eAad;
    }
  }
}

export function linkSigningKey(): Buffer {
  return Buffer.from(hkdfSync("sha256", getMasterKey(), Buffer.alloc(0), Buffer.from("replen-link-sign-v1"), 32));
}

export function admin2faSigningKey(): Buffer {
  return Buffer.from(hkdfSync("sha256", getMasterKey(), Buffer.alloc(0), Buffer.from("replen-admin-2fa-v1"), 32));
}

export function legacyLinkSigningKey(): string {
  const k = process.env.ENCRYPTION_KEY;
  if (!k) throw new Error("ENCRYPTION_KEY required for link signing");
  return k;
}

export function hashIngestToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
