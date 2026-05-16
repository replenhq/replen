import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, eq, gte, sql } from "drizzle-orm";
import { hashIngestToken } from "@/lib/crypto";

const MAX_INGESTS_PER_HOUR = 50;
const MAX_PENDING_MANUAL = 200;

export async function POST(req: Request) {
  const token = req.headers.get("x-ingest-token") ?? req.headers.get("x-digest-token");
  if (!token) return NextResponse.json({ ok: false, error: "missing x-ingest-token" }, { status: 401 });

  const row = await db
    .select({ settings: schema.userSettings, status: schema.users.status })
    .from(schema.userSettings)
    .innerJoin(schema.users, eq(schema.users.id, schema.userSettings.userId))
    .where(eq(schema.userSettings.ingestTokenHash, hashIngestToken(token)))
    .get();
  if (!row) return NextResponse.json({ ok: false, error: "invalid token" }, { status: 401 });
  if (row.status !== "active") return NextResponse.json({ ok: false, error: "account inactive" }, { status: 403 });
  const settings = row.settings;

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const hourCount = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.candidates)
    .where(
      and(
        eq(schema.candidates.userId, settings.userId),
        eq(schema.candidates.source, "manual"),
        gte(schema.candidates.fetchedAt, hourAgo)
      )
    )
    .get();
  if ((hourCount?.n ?? 0) >= MAX_INGESTS_PER_HOUR) {
    return NextResponse.json(
      { ok: false, error: `rate limit: max ${MAX_INGESTS_PER_HOUR} ingests/hour` },
      { status: 429 }
    );
  }
  const pendingCount = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.candidates)
    .where(
      and(
        eq(schema.candidates.userId, settings.userId),
        eq(schema.candidates.source, "manual")
      )
    )
    .get();
  if ((pendingCount?.n ?? 0) >= MAX_PENDING_MANUAL) {
    return NextResponse.json(
      { ok: false, error: `queue full: ${MAX_PENDING_MANUAL} manual candidates outstanding; wait for the next pipeline run` },
      { status: 429 }
    );
  }

  let body: { url?: string; title?: string; note?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid JSON body" }, { status: 400 });
  }
  const url = (body.url ?? "").trim();
  if (!url) return NextResponse.json({ ok: false, error: "url required" }, { status: 400 });

  const m = url.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
  const githubUrl = m ? `https://github.com/${m[1]}/${m[2].replace(/\.git$/, "")}` : null;
  const sourceItemId = `manual:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

  if (githubUrl) {
    const existing = await db
      .select({ id: schema.candidates.id })
      .from(schema.candidates)
      .where(and(eq(schema.candidates.userId, settings.userId), eq(schema.candidates.githubUrl, githubUrl)))
      .get();
    if (existing) return NextResponse.json({ ok: true, deduped: true, candidateId: existing.id });
  }

  const inserted = await db
    .insert(schema.candidates)
    .values({
      userId: settings.userId,
      source: "manual",
      sourceItemId,
      title: body.title ?? null,
      url,
      githubUrl,
      author: body.note ?? null,
      score: 100,
      postedAt: new Date(),
      fetchedAt: new Date(),
      rawJson: null,
    })
    .returning()
    .get();

  return NextResponse.json({ ok: true, candidateId: inserted.id, githubUrl });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type, x-ingest-token, x-digest-token",
      "access-control-max-age": "86400",
      vary: "Origin",
    },
  });
}
