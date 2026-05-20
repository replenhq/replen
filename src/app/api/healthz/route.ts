import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { sql } from "drizzle-orm";

export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();
  try {
    const row = await db.select({ c: sql<number>`count(*)` }).from(schema.users).get();
    const dbMs = Date.now() - startedAt;
    return NextResponse.json(
      { ok: true, db: "ok", users: Number(row?.c ?? 0), dbMs, at: new Date().toISOString() },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch (e) {
    return NextResponse.json(
      { ok: false, db: "error", error: e instanceof Error ? e.message : String(e), at: new Date().toISOString() },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
