import { randomBytes, timingSafeEqual } from "node:crypto";

const ctEqStr = (a: string, b: string): boolean => {
  const ba = Buffer.from(a, "utf8"), bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

type Entry = { token: string; base: string; userId: number; state: string; expiresAt: number };

const g = globalThis as unknown as { __replenCliAuthCodes?: Map<string, Entry> };
g.__replenCliAuthCodes ??= new Map<string, Entry>();
const codes = g.__replenCliAuthCodes;
const TTL_MS = 2 * 60 * 1000;

function purge(): void {
  const now = Date.now();
  for (const [k, v] of codes) {
    if (v.expiresAt < now) codes.delete(k);
  }
}

export function issueCliAuthCode(userId: number, token: string, base: string, state: string): string {
  purge();
  const code = "cac_" + randomBytes(24).toString("base64url");
  codes.set(code, {
    token,
    base,
    userId,
    state,
    expiresAt: Date.now() + TTL_MS,
  });
  return code;
}

export type RedeemResult =
  | { ok: true; token: string; base: string; userId: number }
  | { ok: false; error: string };

export function redeemCliAuthCode(code: string, state: string): RedeemResult {
  purge();
  const entry = codes.get(code);
  if (!entry) return { ok: false, error: "unknown or expired code" };
  codes.delete(code);
  if (!ctEqStr(entry.state, state)) return { ok: false, error: "state mismatch" };
  if (entry.expiresAt < Date.now()) return { ok: false, error: "code expired" };
  return { ok: true, token: entry.token, base: entry.base, userId: entry.userId };
}
