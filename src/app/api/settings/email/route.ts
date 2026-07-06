import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { requireUser } from "@/lib/auth/current-user";

export const dynamic = "force-dynamic";

const FREQS = ["off", "weekly", "twiceweekly", "biweekly", "monthly"];

export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin) {
    const expectedHost = req.headers.get("x-forwarded-host") ?? new URL(req.url).host;
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { originHost = "\0"; }
    if (originHost !== expectedHost) {
      return new NextResponse("cross-origin request rejected", { status: 403 });
    }
  }

  const user = await requireUser();
  const form = await req.formData();

  const freqRaw = String(form.get("briefFrequency") ?? "weekly");
  const briefFrequency = FREQS.includes(freqRaw) ? freqRaw : "weekly";

  const patch = {
    enabled: form.has("enabled"),
    digestEnabled: form.has("digestEnabled"),
    securityAlertsEnabled: form.has("securityAlertsEnabled"),
    weeklyBriefEnabled: briefFrequency !== "off",
    briefFrequency,
    updatedAt: new Date(),
  };

  const existing = await db
    .select({ userId: schema.userSettings.userId })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, user.id))
    .get();
  if (existing) {
    await db.update(schema.userSettings).set(patch).where(eq(schema.userSettings.userId, user.id));
  } else {
    await db.insert(schema.userSettings).values({ userId: user.id, ...patch });
  }

  return NextResponse.redirect(new URL("/settings?saved=1", req.url), 303);
}
