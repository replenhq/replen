import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { sql } from "drizzle-orm";
import { getEmbeddingHealth } from "@/lib/embeddings";
import { keystoneCoverage } from "@/lib/keystone";

export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();
  try {
    await db.select({ c: sql<number>`count(*)` }).from(schema.users).get();
    const dbMs = Date.now() - startedAt;
    const emb = getEmbeddingHealth();
    const embedding = emb.ok
      ? { ok: true, lastSuccessAt: emb.lastSuccessAt }
      : { ok: false, quotaExhausted: emb.lastFailure?.quotaExhausted ?? false, since: emb.lastFailure?.at ?? null, message: emb.lastFailure?.message };
    let keystone: Awaited<ReturnType<typeof keystoneCoverage>> | { error: string };
    try { keystone = await keystoneCoverage(); } catch (e) { keystone = { error: e instanceof Error ? e.message : String(e) }; }
    return NextResponse.json(
      { ok: true, db: "ok", dbMs, embedding, keystone, at: new Date().toISOString() },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch (e) {
    return NextResponse.json(
      { ok: false, db: "error", error: e instanceof Error ? e.message : String(e), at: new Date().toISOString() },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
