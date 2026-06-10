import { createHmac, timingSafeEqual } from "node:crypto";

function key(): string {
  const k = process.env.ENCRYPTION_KEY;
  if (!k) throw new Error("ENCRYPTION_KEY required for queue link signing");
  return k;
}

function signingBasis(userId: number, kind: string, refId: number | null, title: string): string {
  const parts = [String(userId), kind, refId != null ? String(refId) : "", title];
  return parts.map((p) => `${p.length}:${p}`).join("");
}

export function signQueueParams(userId: number, kind: string, refId: number | null, title: string): string {
  return createHmac("sha256", key()).update(signingBasis(userId, kind, refId, title)).digest("hex");
}

export function verifyQueueParams(userId: number, kind: string, refId: number | null, title: string, sig: string): boolean {
  const expected = signQueueParams(userId, kind, refId, title);
  if (typeof sig !== "string" || sig.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}

export function queueAddUrl(userId: number, kind: string, refId: number | null, title: string): string {
  const base = (process.env.CLI_PUBLIC_BASE_URL ?? "https://app.replen.dev").replace(/\/+$/, "");
  const t = title.slice(0, 140);
  const params = new URLSearchParams({
    u: String(userId),
    k: kind,
    r: refId != null ? String(refId) : "",
    t,
    sig: signQueueParams(userId, kind, refId, t),
  });
  return `${base}/api/queue/add?${params.toString()}`;
}
