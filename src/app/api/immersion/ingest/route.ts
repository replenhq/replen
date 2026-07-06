import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import { authenticate, corsHeaders } from "../../mcp/_auth";
import { allowAction, WRITE_LIMIT, WRITE_WINDOW_MS } from "@/lib/rate-limit";
import { resolveProject, effectiveTier, targetsFor, type ImmersionRequest } from "../_shared";
import { embedCodeItems, mergeCodeFacets, blobHasCodeFacets, type CodeItem } from "@/projects/immersion";
import { parseFacetCodeHash } from "@/lib/embeddings";

const MAX_FILES = 300;
const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_BYTES = 12_000_000;

type FileInput = { rel?: unknown; content?: unknown };

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  if (!allowAction(`immersion:${auth.userId}`, WRITE_LIMIT, WRITE_WINDOW_MS)) {
    return NextResponse.json({ error: "rate limit exceeded, slow down" }, { status: 429, headers: corsHeaders });
  }

  let body: ImmersionRequest & { files?: FileInput[] };
  try {
    body = (await req.json()) as ImmersionRequest & { files?: FileInput[] };
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }
  if (!Array.isArray(body.files)) {
    return NextResponse.json({ error: "files array required" }, { status: 400, headers: corsHeaders });
  }
  if (body.files.length > MAX_FILES) {
    return NextResponse.json({ error: `max ${MAX_FILES} files per call` }, { status: 413, headers: corsHeaders });
  }

  const project = await resolveProject(auth.userId, body);
  if (!project) return NextResponse.json({ error: "project not found" }, { status: 404, headers: corsHeaders });

  const tier = effectiveTier(auth.settings.immersionTier, project);
  if (tier === "off") {
    return NextResponse.json({ ok: true, skipped: "immersion-off", unchanged: false, filesEmbedded: 0, chunksEmbedded: 0 }, { headers: corsHeaders });
  }

  const contentByRel = new Map<string, string>();
  let totalBytes = 0;
  for (const f of body.files) {
    const rel = typeof f.rel === "string" ? f.rel.trim().replace(/^[/\\]+/, "").split("\\").join("/") : "";
    const content = typeof f.content === "string" ? f.content : "";
    if (!rel || !content) continue;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_FILE_BYTES) continue;
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return NextResponse.json({ error: "payload too large" }, { status: 413, headers: corsHeaders });
    }
    if (!contentByRel.has(rel)) contentByRel.set(rel, content);
  }

  const targets = targetsFor(project);
  const items: CodeItem[] = [];
  for (const t of targets) {
    const content = contentByRel.get(t.rel);
    if (content === undefined) continue;
    items.push({ tag: t.tag, modality: t.modality, rel: t.rel, content });
  }

  const priorHash = parseFacetCodeHash(project.facetEmbeddings);
  const result = await embedCodeItems(items, { priorHash });
  if (result.unchanged) {
    return NextResponse.json({ ok: true, unchanged: true, filesEmbedded: 0, chunksEmbedded: 0 }, { headers: corsHeaders });
  }
  if (result.facets.length === 0 && !blobHasCodeFacets(project.facetEmbeddings)) {
    return NextResponse.json({ ok: true, unchanged: false, filesEmbedded: 0, chunksEmbedded: 0 }, { headers: corsHeaders });
  }

  await db
    .update(schema.projectProfiles)
    .set({
      facetEmbeddings: mergeCodeFacets(project.facetEmbeddings, result.facets, result.hash),
      updatedAt: new Date(),
    })
    .where(eq(schema.projectProfiles.id, project.id));

  return NextResponse.json(
    { ok: true, unchanged: false, filesEmbedded: result.filesRead, chunksEmbedded: result.chunksEmbedded },
    { headers: corsHeaders },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
