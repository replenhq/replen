import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getTokens } from "next-firebase-auth-edge/lib/next/tokens";
import { authConfig } from "./config";
import { db, schema } from "@/db/client";
import { eq, gte, isNull } from "drizzle-orm";

export type CurrentUser = {
  id: number;
  firebaseUid: string;
  email: string;
  displayName: string | null;
  role: "admin" | "user";
  status: "active" | "pending" | "suspended";
};

export async function getCurrentUser(): Promise<CurrentUser | null> {
  const cookieStore = await cookies();
  const tokens = await getTokens(cookieStore, authConfig);
  if (!tokens) return null;

  const uid = tokens.decodedToken.uid;
  const email = ((tokens.decodedToken.email as string) ?? "").trim().toLowerCase();
  const dt = tokens.decodedToken as {
    email_verified?: boolean;
    source_sign_in_provider?: string;
    firebase?: { sign_in_provider?: string; identities?: Record<string, unknown> };
  };
  const identities = dt.firebase?.identities ?? {};
  const sourceProvider = dt.source_sign_in_provider ?? "";
  const provider = dt.firebase?.sign_in_provider ?? "";
  const isOAuthVerified =
    "google.com" in identities ||
    sourceProvider === "google.com" ||
    provider === "google.com";
  const emailVerified = Boolean(dt.email_verified) || isOAuthVerified;
  const displayName = (tokens.decodedToken.name as string) ?? null;

  let row = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.firebaseUid, uid))
    .get();

  if (!row && email) {
    const invited = await db.select().from(schema.users).where(eq(schema.users.email, email)).get();
    if (invited && invited.firebaseUid.startsWith("invited:")) {
      if (!emailVerified) {
        console.warn(`[auth] refusing to bind invited row for ${email}: email not yet verified by Firebase`);
        return null;
      }
      await db.update(schema.users).set({ firebaseUid: uid, displayName, lastLoginAt: new Date() }).where(eq(schema.users.id, invited.id));
      row = { ...invited, firebaseUid: uid, displayName, lastLoginAt: new Date() } as typeof invited;
    }
  }

  if (!row) {
    const bootstrapEmail = (process.env.BOOTSTRAP_ADMIN_EMAIL ?? "").replace(/\s+/g, "").toLowerCase();
    let matchesBootstrap = !!bootstrapEmail && email === bootstrapEmail && emailVerified;
    if (matchesBootstrap) {
      const existingAdmin = await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.role, "admin"))
        .get();
      if (existingAdmin) {
        console.warn(`[auth] BOOTSTRAP_ADMIN_EMAIL matched ${email} but an admin already exists; creating as normal active user`);
        matchesBootstrap = false;
      }
    }
    if (!matchesBootstrap) {
      if (!emailVerified) {
        console.warn(`[auth] refusing self-serve signup for ${email}: email not yet verified`);
        return null;
      }
      const cap = parseInt(process.env.REPLEN_DAILY_SIGNUP_CAP ?? "500", 10);
      const perDomainCap = parseInt(process.env.REPLEN_DAILY_SIGNUP_CAP_PER_DOMAIN ?? "50", 10);
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const recent = await db
        .select({ email: schema.users.email })
        .from(schema.users)
        .where(gte(schema.users.createdAt, oneDayAgo));
      if (recent.length >= cap) {
        console.warn(`[auth] global daily signup backstop (${cap}) hit; refusing ${email}`);
        return null;
      }
      const domain = email.split("@")[1] ?? "";
      if (domain) {
        const sameDomain = recent.filter((r) => (r.email.split("@")[1] ?? "").toLowerCase() === domain).length;
        if (sameDomain >= perDomainCap) {
          console.warn(`[auth] per-domain daily signup cap (${perDomainCap}) hit for @${domain}; refusing ${email}`);
          return null;
        }
      }
    }
    await db
      .insert(schema.users)
      .values({
        firebaseUid: uid,
        email,
        displayName,
        role: matchesBootstrap ? "admin" : "user",
        status: "active",
        canUseSharedLlm: matchesBootstrap,
        createdAt: new Date(),
        lastLoginAt: new Date(),
      })
      .onConflictDoNothing();
    row = await db.select().from(schema.users).where(eq(schema.users.firebaseUid, uid)).get();
    if (!row) {
      const byEmail = await db.select().from(schema.users).where(eq(schema.users.email, email)).get();
      if (byEmail) {
        console.warn(`[auth] sign-in for ${email} with uid ${uid} conflicts with existing row (uid=${byEmail.firebaseUid}); refusing to rebind`);
      }
      return null;
    }
    if (matchesBootstrap) {
      await db.update(schema.candidates).set({ userId: row.id }).where(isNull(schema.candidates.userId));
      await db.update(schema.projectProfiles).set({ userId: row.id }).where(isNull(schema.projectProfiles.userId));
      await db.update(schema.matches).set({ userId: row.id }).where(isNull(schema.matches.userId));
      await db.update(schema.digestRuns).set({ userId: row.id }).where(isNull(schema.digestRuns.userId));
    } else {
      console.log(`[auth] new active account created for ${email} (self-serve signup)`);
    }
  } else {
    await db.update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, row.id));
  }

  if (row.status === "suspended") return null;
  return {
    id: row.id,
    firebaseUid: row.firebaseUid,
    email: row.email,
    displayName: row.displayName,
    role: row.role as "admin" | "user",
    status: row.status as "active" | "pending" | "suspended",
  };
}

export async function requireUser(): Promise<CurrentUser> {
  const u = await getCurrentUser();
  if (!u) throw new Error("unauthenticated");
  if (u.status === "pending") redirect("/pending");
  return u;
}

export class ForbiddenError extends Error {
  constructor(message = "forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}

export async function requireAdmin(): Promise<CurrentUser> {
  const u = await requireUser();
  if (u.role !== "admin") throw new ForbiddenError("admin role required");
  return u;
}
