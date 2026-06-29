import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { authMiddleware, redirectToLogin } from "next-firebase-auth-edge";
import { authConfig } from "@/lib/auth/config";

const PUBLIC_PATHS = ["/login", "/api/login", "/api/logout", "/signed-out", "/demo"];

function isPublic(pathname: string) {
  if (pathname.startsWith("/_next/") || pathname.includes(".")) return true;
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://www.gstatic.com https://apis.google.com https://*.firebaseapp.com`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://securetoken.googleapis.com https://identitytoolkit.googleapis.com https://*.firebaseapp.com",
    "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://www.threads.com https://www.tiktok.com",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, "");
}

function applySecurityHeaders(res: NextResponse, nonce: string): NextResponse {
  res.headers.set("Content-Security-Policy", buildCsp(nonce));
  res.headers.set("x-nonce", nonce);
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  res.headers.set("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  return res;
}

function rejectIfNotCloudflare(request: NextRequest): NextResponse | null {
  if (process.env.REQUIRE_CLOUDFLARE !== "1") return null;
  const path = request.nextUrl.pathname;
  if (path === "/api/whoami" || path === "/api/healthz") return null;
  const cfIp = request.headers.get("cf-connecting-ip");
  if (!cfIp) {
    return new NextResponse(null, { status: 421 });
  }
  const expected = process.env.CF_ORIGIN_SECRET;
  if (expected) {
    const got = request.headers.get("x-replen-edge-secret");
    if (!got || got !== expected) {
      return new NextResponse(null, { status: 421 });
    }
  }
  return null;
}

export async function middleware(request: NextRequest) {
  const reject = rejectIfNotCloudflare(request);
  if (reject) return reject;

  const nonce = generateNonce();
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set("x-nonce", nonce);
  forwardedHeaders.delete("x-replen-on-demo");

  const isDemoPath = request.nextUrl.pathname === "/demo" || request.nextUrl.pathname.startsWith("/demo/");
  if (isDemoPath) {
    forwardedHeaders.set("x-replen-on-demo", "1");
  }

  if (request.nextUrl.pathname.startsWith("/api/sync")) {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (request.nextUrl.pathname === "/api/whoami") {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (request.nextUrl.pathname === "/api/healthz") {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (request.nextUrl.pathname === "/api/status") {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (request.nextUrl.pathname.startsWith("/api/ingest")) {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (request.nextUrl.pathname.startsWith("/api/mcp/")) {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (
    request.nextUrl.pathname.startsWith("/api/inventory/") ||
    request.nextUrl.pathname === "/api/state" ||
    request.nextUrl.pathname === "/api/triage" ||
    request.nextUrl.pathname.startsWith("/api/projects/") ||
    request.nextUrl.pathname.startsWith("/api/graph/") ||
    request.nextUrl.pathname.startsWith("/api/immersion/") ||
    request.nextUrl.pathname === "/api/settings/immersion" ||
    request.nextUrl.pathname === "/api/queue" ||
    request.nextUrl.pathname.startsWith("/api/queue/") ||
    request.nextUrl.pathname.startsWith("/api/email/unsubscribe")
  ) {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }
  if (request.nextUrl.pathname.startsWith("/api/cli-auth/exchange")) {
    return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
  }

  return authMiddleware(request, {
    ...authConfig,
    loginPath: "/api/login",
    logoutPath: "/__lib_logout_unused",
    handleValidToken: async (_tokens, headers) => {
      const merged = new Headers(headers);
      merged.set("x-nonce", nonce);
      merged.delete("x-replen-on-demo");
      if (isDemoPath) merged.set("x-replen-on-demo", "1");
      return applySecurityHeaders(NextResponse.next({ request: { headers: merged } }), nonce);
    },
    handleInvalidToken: async () => {
      if (isPublic(request.nextUrl.pathname)) return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
      return applySecurityHeaders(redirectToLogin(request, { path: "/login", publicPaths: PUBLIC_PATHS }), nonce);
    },
    handleError: async (error) => {
      console.error("[auth middleware]", error);
      if (isPublic(request.nextUrl.pathname)) return applySecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), nonce);
      return applySecurityHeaders(redirectToLogin(request, { path: "/login", publicPaths: PUBLIC_PATHS }), nonce);
    },
  });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
