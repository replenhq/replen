import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { authMiddleware, redirectToLogin } from "next-firebase-auth-edge";
import { authConfig } from "@/lib/auth/config";

const PUBLIC_PATHS = ["/login", "/api/login", "/api/logout"];

function isPublic(pathname: string) {
  if (pathname.startsWith("/_next/") || pathname.includes(".")) return true;
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.gstatic.com https://apis.google.com https://*.firebaseapp.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://securetoken.googleapis.com https://identitytoolkit.googleapis.com",
  "frame-src 'self' https://www.threads.com https://www.tiktok.com",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

function applySecurityHeaders(res: NextResponse): NextResponse {
  res.headers.set("Content-Security-Policy", CSP_DIRECTIVES);
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  res.headers.set("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  return res;
}

export async function middleware(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith("/api/sync")) {
    return applySecurityHeaders(NextResponse.next());
  }
  if (request.nextUrl.pathname === "/api/whoami") {
    return applySecurityHeaders(NextResponse.next());
  }
  if (request.nextUrl.pathname.startsWith("/api/ingest")) {
    return applySecurityHeaders(NextResponse.next());
  }
  if (request.nextUrl.pathname.startsWith("/api/mcp/")) {
    return applySecurityHeaders(NextResponse.next());
  }

  return authMiddleware(request, {
    ...authConfig,
    loginPath: "/api/login",
    logoutPath: "/api/logout",
    handleValidToken: async (_tokens, headers) => {
      return applySecurityHeaders(NextResponse.next({ request: { headers } }));
    },
    handleInvalidToken: async (reason) => {
      if (isPublic(request.nextUrl.pathname)) return applySecurityHeaders(NextResponse.next());
      return applySecurityHeaders(redirectToLogin(request, { path: "/login", publicPaths: PUBLIC_PATHS }));
    },
    handleError: async (error) => {
      console.error("[auth middleware]", error);
      if (isPublic(request.nextUrl.pathname)) return applySecurityHeaders(NextResponse.next());
      return applySecurityHeaders(redirectToLogin(request, { path: "/login", publicPaths: PUBLIC_PATHS }));
    },
  });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
