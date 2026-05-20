import { NextResponse } from "next/server";
import { redeemCliAuthCode } from "@/lib/cli-auth-codes";

type Bucket = { tokens: number; refilledAt: number };
const buckets = new Map<string, Bucket>();
const RATE_REFILL_MS = 60_000;
const RATE_CAPACITY = 10;
function takeBucketToken(ip: string): boolean {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: RATE_CAPACITY, refilledAt: now };
    buckets.set(ip, b);
  }
  const elapsed = now - b.refilledAt;
  if (elapsed > 0) {
    const refill = (elapsed / RATE_REFILL_MS) * RATE_CAPACITY;
    b.tokens = Math.min(RATE_CAPACITY, b.tokens + refill);
    b.refilledAt = now;
  }
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  if (buckets.size > 1000) {
    for (const [k, v] of buckets) {
      if (now - v.refilledAt > 5 * RATE_REFILL_MS) buckets.delete(k);
    }
  }
  return true;
}

function callerIp(req: Request): string {
  const real = req.headers.get("x-real-ip");
  if (real) return real.trim();
  const cf = req.headers.get("cf-connecting-ip");
  if (cf) return cf.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

export async function POST(req: Request) {
  if (!takeBucketToken(callerIp(req))) {
    return NextResponse.json({ ok: false, error: "rate limit" }, { status: 429 });
  }
  let body: { code?: string; state?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid JSON" }, { status: 400 });
  }
  const code = (body.code ?? "").trim();
  const state = (body.state ?? "").trim();
  if (!/^cac_[A-Za-z0-9_-]{16,}$/.test(code)) {
    return NextResponse.json({ ok: false, error: "invalid code" }, { status: 400 });
  }
  if (!/^[a-f0-9]{32,128}$/i.test(state)) {
    return NextResponse.json({ ok: false, error: "invalid state" }, { status: 400 });
  }
  const r = redeemCliAuthCode(code, state);
  if (!r.ok) {
    console.warn(`[/api/cli-auth/exchange] redeem failed ip=${callerIp(req)} reason=${r.error}`);
    return NextResponse.json({ ok: false, error: r.error }, { status: 400 });
  }
  return NextResponse.json({ ok: true, token: r.token, base: r.base });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204 });
}
