import { NextRequest, NextResponse } from "next/server";
import { removeAuthCookies } from "next-firebase-auth-edge/lib/next/cookies";
import { authConfig } from "@/lib/auth/config";
import { publicUrlFrom } from "@/lib/forwarded-url";

export async function GET(request: NextRequest) {
  const cleared = await removeAuthCookies(request.headers, {
    cookieName: authConfig.cookieName,
    cookieSerializeOptions: authConfig.cookieSerializeOptions,
  });
  const target = publicUrlFrom(request, "/signed-out");
  const res = NextResponse.redirect(target);
  cleared.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") res.headers.append("set-cookie", value);
  });
  return res;
}
