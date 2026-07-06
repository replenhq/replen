import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { and, eq } from "drizzle-orm";
import { authenticate, corsHeaders } from "../mcp/_auth";
import { recomputeRepoQuality } from "@/lib/repo-quality";
import { resolveOrCreateRepoId } from "@/lib/resolve-repo";
import { allowAction, WRITE_LIMIT, WRITE_WINDOW_MS } from "@/lib/rate-limit";
import { sanitizeForMarkdown } from "@/lib/handoff-template";

type TriageBody = {
  repo?: string;
  repoId?: number;
  project?: string | null;
  projectId?: number | null;
  verdict?: string;
  score?: number;
  effortBand?: string;
  oneLine?: string;
  writeup?: string;
  sessionId?: string;
  matchedFacet?: string;
  facetModality?: string;
  reasonCode?: string;
  cosine?: number;
  depsConfirmed?: string[];
  depsSuperseded?: string[];
};

const VALID_VERDICTS = ["adopt", "port", "cherry-pick", "clean-room", "upgrade", "skip", "defer"] as const;
const VALID_EFFORTS = ["quick", "moderate", "deep"] as const;
const VALID_REASONS = ["fit", "modality-collision", "task-collision", "covered", "wrong-posture", "low-quality", "other"] as const;

const MAX_WRITEUP_BYTES = 16 * 1024;
const MAX_ONELINE_CHARS = 280;

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  }
  if (!allowAction(`writes:${auth.userId}`, WRITE_LIMIT, WRITE_WINDOW_MS)) {
    return NextResponse.json({ error: "rate limit exceeded, slow down" }, { status: 429, headers: corsHeaders });
  }

  let body: TriageBody;
  try {
    body = (await req.json()) as TriageBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }

  if (!body.verdict || !VALID_VERDICTS.includes(body.verdict as typeof VALID_VERDICTS[number])) {
    return NextResponse.json(
      { error: `verdict must be one of: ${VALID_VERDICTS.join(", ")}` },
      { status: 400, headers: corsHeaders },
    );
  }
  if (body.effortBand && !VALID_EFFORTS.includes(body.effortBand as typeof VALID_EFFORTS[number])) {
    return NextResponse.json(
      { error: `effortBand must be one of: ${VALID_EFFORTS.join(", ")}` },
      { status: 400, headers: corsHeaders },
    );
  }
  if (body.reasonCode && !VALID_REASONS.includes(body.reasonCode as typeof VALID_REASONS[number])) {
    return NextResponse.json(
      { error: `reasonCode must be one of: ${VALID_REASONS.join(", ")}` },
      { status: 400, headers: corsHeaders },
    );
  }
  if (typeof body.score === "number" && (body.score < 0 || body.score > 100)) {
    return NextResponse.json({ error: "score must be 0-100" }, { status: 400, headers: corsHeaders });
  }
  if (body.oneLine && body.oneLine.length > MAX_ONELINE_CHARS) {
    return NextResponse.json(
      { error: `oneLine exceeds ${MAX_ONELINE_CHARS} chars` },
      { status: 400, headers: corsHeaders },
    );
  }
  if (body.writeup && Buffer.byteLength(body.writeup, "utf8") > MAX_WRITEUP_BYTES) {
    return NextResponse.json(
      { error: `writeup exceeds ${MAX_WRITEUP_BYTES} bytes` },
      { status: 400, headers: corsHeaders },
    );
  }

  let repoId: number | null = null;
  if (typeof body.repoId === "number") {
    const r = await db.select().from(schema.repos).where(eq(schema.repos.id, body.repoId)).get();
    if (!r) return NextResponse.json({ error: "repo not found" }, { status: 404, headers: corsHeaders });
    repoId = r.id;
  } else if (typeof body.repo === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(body.repo)) {
    const [owner, name] = body.repo.split("/");
    repoId = await resolveOrCreateRepoId(owner, name);
  } else {
    return NextResponse.json(
      { error: "must specify repoId (number) or repo ('owner/name')" },
      { status: 400, headers: corsHeaders },
    );
  }

  let projectId: number | null = null;
  if (typeof body.projectId === "number") {
    const p = await db
      .select({ id: schema.projectProfiles.id })
      .from(schema.projectProfiles)
      .where(and(eq(schema.projectProfiles.id, body.projectId), eq(schema.projectProfiles.userId, auth.userId)))
      .get();
    if (!p) return NextResponse.json({ error: "project not found for this user" }, { status: 404, headers: corsHeaders });
    projectId = p.id;
  } else if (typeof body.project === "string" && body.project.length > 0) {
    const p = await db
      .select({ id: schema.projectProfiles.id })
      .from(schema.projectProfiles)
      .where(and(eq(schema.projectProfiles.slug, body.project), eq(schema.projectProfiles.userId, auth.userId)))
      .get();
    if (!p) return NextResponse.json({ error: "project slug not found for this user" }, { status: 404, headers: corsHeaders });
    projectId = p.id;
  }

  const inserted = await db
    .insert(schema.triageEvents)
    .values({
      userId: auth.userId,
      repoId: repoId!,
      projectId,
      verdict: body.verdict,
      score: typeof body.score === "number" ? Math.round(body.score) : null,
      effortBand: body.effortBand ?? null,
      oneLine: typeof body.oneLine === "string" ? body.oneLine.slice(0, 500) : null,
      writeup: typeof body.writeup === "string" ? sanitizeForMarkdown(body.writeup).slice(0, 20000) : null,
      sessionId: typeof body.sessionId === "string" ? body.sessionId.slice(0, 200) : null,
      matchedFacet: typeof body.matchedFacet === "string" ? body.matchedFacet.slice(0, 120) : null,
      facetModality: typeof body.facetModality === "string" ? body.facetModality.slice(0, 120) : null,
      reasonCode: body.reasonCode ?? null,
      matchedCosine: typeof body.cosine === "number" && body.cosine >= -1 && body.cosine <= 1 ? body.cosine : null,
      createdAt: new Date(),
    })
    .returning({ id: schema.triageEvents.id })
    .get();

  try {
    await recomputeRepoQuality(repoId!);
  } catch (e) {
    console.warn(`[triage] repo_quality recompute failed for repo ${repoId}:`, e);
  }

  const cleanDeps = (v: unknown): string[] =>
    Array.isArray(v) ? Array.from(new Set(v.filter((d): d is string => typeof d === "string").map((d) => d.trim().toLowerCase()).filter(Boolean))).slice(0, 20) : [];
  const depsConfirmed = cleanDeps(body.depsConfirmed);
  const depsSuperseded = cleanDeps(body.depsSuperseded);
  if (depsConfirmed.length > 0 && projectId != null) {
    try {
      const proj = await db.select({ dv: schema.projectProfiles.depVersions }).from(schema.projectProfiles)
        .where(and(eq(schema.projectProfiles.id, projectId), eq(schema.projectProfiles.userId, auth.userId))).get();
      let map: Record<string, string> = {};
      try { map = proj?.dv ? (JSON.parse(proj.dv) as Record<string, string>) : {}; } catch { map = {}; }
      let changed = false;
      for (const d of depsConfirmed) if (!(d in map)) { map[d] = "unknown"; changed = true; }
      if (changed) await db.update(schema.projectProfiles).set({ depVersions: JSON.stringify(map), updatedAt: new Date() })
        .where(eq(schema.projectProfiles.id, projectId));
    } catch (e) { console.warn(`[triage] depsConfirmed merge failed for project ${projectId}:`, e); }
  }
  for (const tool of depsSuperseded) {
    try {
      await db.insert(schema.toolPrefs).values({ userId: auth.userId, tool, migrateOff: true, updatedAt: new Date() })
        .onConflictDoUpdate({ target: [schema.toolPrefs.userId, schema.toolPrefs.tool], set: { migrateOff: true, updatedAt: new Date() } });
    } catch (e) { console.warn(`[triage] depsSuperseded migrate-off failed for ${tool}:`, e); }
  }

  return NextResponse.json(
    { ok: true, eventId: inserted?.id, repoId, projectId, verdict: body.verdict, depsConfirmed: depsConfirmed.length, depsSuperseded: depsSuperseded.length },
    { headers: corsHeaders },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
