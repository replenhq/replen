import { createHmac, timingSafeEqual } from "node:crypto";

export type UnsubScope = "all" | "brief" | "alerts" | "digest";
const SCOPES: readonly string[] = ["all", "brief", "alerts", "digest"];

function key(): string {
  const k = process.env.ENCRYPTION_KEY;
  if (!k) throw new Error("ENCRYPTION_KEY required for unsubscribe link signing");
  return k;
}

function basis(userId: number, scope: string): string {
  return [String(userId), scope].map((p) => `${p.length}:${p}`).join("");
}

export function signUnsub(userId: number, scope: UnsubScope): string {
  return createHmac("sha256", key()).update(basis(userId, scope)).digest("hex");
}

export function verifyUnsub(userId: number, scope: string, sig: string): boolean {
  if (!SCOPES.includes(scope)) return false;
  const expected = signUnsub(userId, scope as UnsubScope);
  if (typeof sig !== "string" || sig.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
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
