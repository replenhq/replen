function normalizePrivateKey(): string {
  const b64 = process.env.FIREBASE_PRIVATE_KEY_BASE64;
  if (b64) {
    try {
      return atob(b64.trim());
    } catch {
    }
  }
  const raw = process.env.FIREBASE_PRIVATE_KEY || "";
  return raw.replace(/\\n/g, "\n");
}

const isProd = process.env.NODE_ENV === "production";

const cookieSignatureKeys = [
  process.env.COOKIE_SECRET_CURRENT,
  process.env.COOKIE_SECRET_PREVIOUS,
].filter((k): k is string => typeof k === "string" && k.length > 0);

export const authConfig = {
  apiKey: (process.env.FIREBASE_API_KEY || process.env.NEXT_PUBLIC_FIREBASE_API_KEY)!,
  cookieName: "__session",
  cookieSignatureKeys,
  cookieSerializeOptions: {
    path: "/",
    httpOnly: true,
    secure: isProd,
    sameSite: "lax" as const,
    maxAge: 12 * 60 * 60 * 24,
    domain: isProd ? (process.env.AUTH_COOKIE_DOMAIN || undefined) : undefined,
  },
  serviceAccount: {
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID!,
    clientEmail: (process.env.FIREBASE_CLIENT_EMAIL || "").trim(),
    privateKey: normalizePrivateKey(),
  },
  enableMultipleCookies: true,
  debug: !isProd,
};
