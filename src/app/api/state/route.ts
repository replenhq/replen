import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, eq, sql } from "drizzle-orm";
import { authenticate, corsHeaders } from "../mcp/_auth";
import { resolveOrCreateRepoId } from "@/lib/resolve-repo";
import { allowAction, WRITE_LIMIT, WRITE_WINDOW_MS } from "@/lib/rate-limit";

type StateBody = {
  repoId?: number;
  repo?: string;
  projectId?: number | null;
  status?: "starred" | "hidden" | "handed_off" | "surfaced";
  handoffPrUrl?: string;
  userNote?: string;
};

const VALID_STATUSES = ["starred", "hidden", "handed_off", "surfaced"] as const;

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  }
  if (!allowAction(`writes:${auth.userId}`, WRITE_LIMIT, WRITE_WINDOW_MS)) {
    return NextResponse.json({ error: "rate limit exceeded, slow down" }, { status: 429, headers: corsHeaders });
  }

  let body: StateBody;
  try {
    body = (await req.json()) as StateBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }

  if (!body.status || !VALID_STATUSES.includes(body.status)) {
    return NextResponse.json(
      { error: `status must be one of: ${VALID_STATUSES.join(", ")}` },
      { status: 400, headers: corsHeaders },
    );
  }

  let repoId: number | null = null;
  if (typeof body.repoId === "number") {
    const r = await db.select().from(schema.repos).where(eq(schema.repos.id, body.repoId)).get();
    if (!r) return NextResponse.json({ error: "repo not found" }, { status: 404, headers: corsHeaders });
    repoId = r.id;
  } else if (typeof body.repo === "string" && /^[^/]+\/[^/]+$/.test(body.repo)) {
    const [owner, name] = body.repo.split("/");
    repoId = await resolveOrCreateRepoId(owner, name);
  } else {
    return NextResponse.json(
      { error: "must specify repoId (number) or repo ('owner/name')" },
      { status: 400, headers: corsHeaders },
    );
  }

  let projectId: number | null = null;
  if (body.projectId != null) {
    const p = await db
      .select({ id: schema.projectProfiles.id })
      .from(schema.projectProfiles)
      .where(and(eq(schema.projectProfiles.id, body.projectId), eq(schema.projectProfiles.userId, auth.userId)))
      .get();
    if (!p) {
      return NextResponse.json({ error: "project not found for this user" }, { status: 404, headers: corsHeaders });
    }
    projectId = p.id;
  }

  const now = new Date();

  const existing = await db
    .select()
    .from(schema.userMatchState)
    .where(and(
      eq(schema.userMatchState.userId, auth.userId),
      eq(schema.userMatchState.repoId, repoId!),
      projectId === null
        ? sql`${schema.userMatchState.projectId} IS NULL`
        : eq(schema.userMatchState.projectId, projectId),
    ))
    .get();

  const isSurfaced = body.status === "surfaced";
  if (existing) {
    await db
      .update(schema.userMatchState)
      .set({
        status: body.status,
        ...(isSurfaced
          ? {
              surfacedAt: now,
              surfacedCount: sql`${schema.userMatchState.surfacedCount} + 1`,
            }
          : { actionAt: now }),
        ...(body.handoffPrUrl !== undefined ? { handoffPrUrl: body.handoffPrUrl } : {}),
        ...(body.userNote !== undefined ? { userNote: body.userNote } : {}),
      })
      .where(eq(schema.userMatchState.id, existing.id));
  } else {
    await db.insert(schema.userMatchState).values({
      userId: auth.userId,
      repoId: repoId!,
      projectId,
      status: body.status,
      surfacedAt: now,
      surfacedCount: isSurfaced ? 1 : 0,
      actionAt: isSurfaced ? null : now,
      handoffPrUrl: body.handoffPrUrl ?? null,
      userNote: body.userNote ?? null,
    });
  }

  return NextResponse.json({ ok: true, repoId, projectId, status: body.status }, { headers: corsHeaders });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
