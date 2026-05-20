import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import type { CurrentUser } from "./current-user";

export const DEMO_USER_EMAIL = (process.env.DEMO_USER_EMAIL ?? "demo@replen.dev").toLowerCase();

export function isDemoUser(user: { email: string }): boolean {
  return user.email.toLowerCase() === DEMO_USER_EMAIL;
}

export async function getDemoUser(): Promise<CurrentUser> {
  const row = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, DEMO_USER_EMAIL))
    .get();
  if (!row) notFound();
  return {
    id: row.id,
    firebaseUid: row.firebaseUid,
    email: row.email,
    displayName: row.displayName ?? null,
    role: row.role as "admin" | "user",
    status: row.status as "active" | "pending" | "suspended",
  };
}

import { requireUser } from "./current-user";

export async function requireWritableUser() {
  const user = await requireUser();
  if (isDemoUser(user)) {
    throw new Error("This is the read-only demo. Sign up at /login to use it on your own repos.");
  }
  return user;
}
