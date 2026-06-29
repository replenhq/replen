import { createHmac, timingSafeEqual, type BinaryLike } from "node:crypto";
import { linkSigningKey, legacyLinkSigningKey } from "./crypto";

export type UnsubScope = "all" | "brief" | "alerts" | "digest";
const SCOPES: readonly string[] = ["all", "brief", "alerts", "digest"];

function basis(userId: number, scope: string): string {
  return [String(userId), scope].map((p) => `${p.length}:${p}`).join("");
}

const hmac = (k: BinaryLike, b: string): string => createHmac("sha256", k).update(b).digest("hex");
const ctEq = (sig: string, expected: string): boolean => {
  if (typeof sig !== "string" || sig.length !== expected.length) return false;
  try { return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex")); } catch { return false; }
};

export function signUnsub(userId: number, scope: UnsubScope): string {
  return hmac(linkSigningKey(), basis(userId, scope));
}

export function verifyUnsub(userId: number, scope: string, sig: string): boolean {
  if (!SCOPES.includes(scope)) return false;
  const b = basis(userId, scope as UnsubScope);
  return ctEq(sig, hmac(linkSigningKey(), b)) || ctEq(sig, hmac(legacyLinkSigningKey(), b));
}

function baseUrl(): string {
  return (process.env.CLI_PUBLIC_BASE_URL ?? "https://app.replen.dev").replace(/\/+$/, "");
}

export function unsubscribeUrl(userId: number, scope: UnsubScope): string {
  const params = new URLSearchParams({ u: String(userId), s: scope, sig: signUnsub(userId, scope) });
  return `${baseUrl()}/api/email/unsubscribe?${params.toString()}`;
}

export function prefsUrl(): string {
  return `${baseUrl()}/settings`;
}

export function dashboardUrl(): string {
  return baseUrl();
}
