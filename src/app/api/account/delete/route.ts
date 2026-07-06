import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { deleteUserAndAllData } from "@/lib/account-delete";
import { removeAuthCookies } from "next-firebase-auth-edge/lib/next/cookies";
import { authConfig } from "@/lib/auth/config";
import { publicUrlFrom } from "@/lib/forwarded-url";

export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.redirect(publicUrlFrom(req, "/login"), { status: 303 });
  }

  const form = await req.formData().catch(() => null);
  const confirm = (form?.get("confirm") ?? "").toString().trim();
  if (confirm !== "DELETE") {
    return NextResponse.redirect(publicUrlFrom(req, "/settings?error=confirm-delete"), { status: 303 });
  }

  const userId = user.id;
  await deleteUserAndAllData(userId);
  console.log(`[account] deleted user ${userId} and all owned data`);

  const cleared = await removeAuthCookies(req.headers, {
    cookieName: authConfig.cookieName,
    cookieSerializeOptions: authConfig.cookieSerializeOptions,
  });
  const res = NextResponse.redirect(publicUrlFrom(req, "/signed-out"), { status: 303 });
  cleared.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") res.headers.append("set-cookie", value);
  });
  return res;
}
