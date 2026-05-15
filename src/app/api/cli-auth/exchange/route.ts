import { NextResponse } from "next/server";
import { redeemCliAuthCode } from "@/lib/cli-auth-codes";

export async function POST(req: Request) {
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
    return NextResponse.json({ ok: false, error: r.error }, { status: 400 });
  }
  return NextResponse.json({ ok: true, token: r.token, base: r.base });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204 });
}
