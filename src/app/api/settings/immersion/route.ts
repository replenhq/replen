import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { authenticate, corsHeaders } from "../../mcp/_auth";

const ALLOWED = new Set(["off", "embeddings"]);

export async function GET(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  return NextResponse.json({ tier: auth.settings.immersionTier ?? "off" }, { headers: corsHeaders });
}

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });

  let body: { tier?: unknown };
  try {
    body = (await req.json()) as { tier?: unknown };
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }
  const tier = typeof body.tier === "string" ? body.tier.trim().toLowerCase() : "";
  if (!ALLOWED.has(tier)) {
    return NextResponse.json({ error: "tier must be 'off' or 'embeddings'" }, { status: 400, headers: corsHeaders });
  }

  await db
    .update(schema.userSettings)
    .set({ immersionTier: tier, updatedAt: new Date() })
    .where(eq(schema.userSettings.userId, auth.userId));

  return NextResponse.json({ ok: true, tier }, { headers: corsHeaders });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
