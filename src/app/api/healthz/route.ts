import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { sql } from "drizzle-orm";
import { getEmbeddingHealth } from "@/lib/embeddings";

export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();
  try {
    await db.select({ c: sql<number>`count(*)` }).from(schema.users).get();
    const dbMs = Date.now() - startedAt;
    const emb = getEmbeddingHealth();
    const embedding = emb.ok
      ? { ok: true }
      : { ok: false, quotaExhausted: emb.lastFailure?.quotaExhausted ?? false };
    return NextResponse.json(
      { ok: true, db: "ok", dbMs, embedding, at: new Date().toISOString() },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch (e) {
    console.error("[healthz] db check failed:", e instanceof Error ? e.message : String(e));
    return NextResponse.json(
      { ok: false, db: "error", error: "db unreachable", at: new Date().toISOString() },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
