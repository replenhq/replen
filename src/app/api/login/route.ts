import { NextRequest, NextResponse } from "next/server";
import { setAuthCookies } from "next-firebase-auth-edge/lib/next/cookies";
import { authConfig } from "@/lib/auth/config";

function decodeJwtPayload(authzHeader: string): { email?: string; email_verified?: boolean } | null {
  const m = /^bearer\s+(.+)$/i.exec(authzHeader);
  if (!m) return null;
  const parts = m[1].split(".");
  if (parts.length !== 3) return null;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  try {
    const payload = decodeJwtPayload(request.headers.get("authorization") ?? "");
    const email = (payload?.email ?? "").toLowerCase().trim();
    const emailVerified = Boolean(payload?.email_verified);
    if (!email) {
      return NextResponse.json({ error: "Sign-in failed: no email on token." }, { status: 401 });
    }
    if (!emailVerified) {
      return NextResponse.json({ error: "Please verify your email address with the provider first, then try again." }, { status: 403 });
    }
    return await setAuthCookies(request.headers, { ...authConfig, enableMultipleCookies: true });
  } catch (err) {
    console.error("Login error:", err);
    return NextResponse.json(
      { error: "Login failed" },
      { status: 500 }
    );
  }
}
