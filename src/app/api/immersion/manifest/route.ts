import { NextResponse } from "next/server";
import { authenticate, corsHeaders } from "../../mcp/_auth";
import { resolveProject, effectiveTier, targetsFor, type ImmersionRequest } from "../_shared";
import { parseFacetCodeHash } from "@/lib/embeddings";

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });

  let body: ImmersionRequest;
  try {
    body = (await req.json()) as ImmersionRequest;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }

  const project = await resolveProject(auth.userId, body);
  if (!project) return NextResponse.json({ error: "project not found" }, { status: 404, headers: corsHeaders });

  const tier = effectiveTier(auth.settings.immersionTier, project);
  if (tier === "off") {
    return NextResponse.json({ tier, paths: [], storedCodeHash: null }, { headers: corsHeaders });
  }

  const paths = Array.from(new Set(targetsFor(project).map((t) => t.rel)));
  const storedCodeHash = parseFacetCodeHash(project.facetEmbeddings);
  return NextResponse.json({ tier, paths, storedCodeHash }, { headers: corsHeaders });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
