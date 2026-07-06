import { requireUser } from "./current-user";

export const DEMO_USER_EMAIL = (process.env.DEMO_USER_EMAIL ?? "demo@replen.dev").toLowerCase();

export function isDemoUser(user: { email: string }): boolean {
  return user.email.toLowerCase() === DEMO_USER_EMAIL;
}

export async function requireWritableUser() {
  const user = await requireUser();
  if (isDemoUser(user)) {
    throw new Error("This is the read-only demo account. Sign up at /login to use Replen on your own repos.");
  }
  return user;
}
