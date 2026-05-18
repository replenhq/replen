import { NextRequest, NextResponse } from "next/server";
import { setAuthCookies } from "next-firebase-auth-edge/lib/next/cookies";
import { getFirebaseAuth } from "next-firebase-auth-edge/lib/auth";
import { authConfig } from "@/lib/auth/config";

export async function GET(request: NextRequest) {
  try {
    const authz = request.headers.get("authorization") ?? "";
    const m = /^bearer\s+(.+)$/i.exec(authz);
    if (!m) {
      return NextResponse.json({ error: "Sign-in failed: no token." }, { status: 401 });
    }
    const idToken = m[1];
    const { verifyIdToken } = getFirebaseAuth({
      serviceAccount: authConfig.serviceAccount,
      apiKey: authConfig.apiKey,
    });
    let decoded;
    try {
      decoded = await verifyIdToken(idToken);
    } catch {
      return NextResponse.json({ error: "Sign-in failed: invalid token." }, { status: 401 });
    }
    const email = (decoded.email ?? "").toLowerCase().trim();
    const emailVerified = Boolean(decoded.email_verified);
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
