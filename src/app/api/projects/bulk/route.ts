import { NextResponse } from "next/server";
import { db, schema } from "@/db/client";
import { eq } from "drizzle-orm";
import { authenticate, corsHeaders } from "../../mcp/_auth";
import { allowAction, WRITE_LIMIT, WRITE_WINDOW_MS } from "@/lib/rate-limit";

type BulkProjectInput = {
  slug?: string;
  githubFullName?: string;
  name?: string;
  tags?: string[];
  primaryLanguage?: string;
  localPath?: string;
};

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/i;
const REPO_RE = /^[\w.-]{1,80}\/[\w.-]{1,80}$/;

function normaliseTag(t: unknown): string | null {
  if (typeof t !== "string") return null;
  const trimmed = t.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 40) return null;
  return trimmed;
}

const GENERIC_NAMES = new Set([
  "nextn", "next-app", "create-next-app", "nextjs", "next", "my-app", "myapp",
  "my-project", "myproject", "app", "web", "webapp", "frontend", "backend",
  "client", "server", "project", "vite-project", "vite-app", "react-app",
  "turborepo", "my-turborepo", "monorepo", "example", "template", "starter",
  "boilerplate", "hello-world", "test", "demo", "untitled",
]);
const isGenericName = (n: string) => GENERIC_NAMES.has(n.trim().toLowerCase());

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
  if (!allowAction(`bulk:${auth.userId}`, WRITE_LIMIT, WRITE_WINDOW_MS)) {
    return NextResponse.json({ error: "rate limit exceeded, slow down" }, { status: 429, headers: corsHeaders });
  }

  let body: { projects?: BulkProjectInput[] };
  try {
    body = (await req.json()) as { projects?: BulkProjectInput[] };
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400, headers: corsHeaders });
  }
  if (!Array.isArray(body.projects) || body.projects.length === 0) {
    return NextResponse.json({ error: "projects array required (non-empty)" }, { status: 400, headers: corsHeaders });
  }
  if (body.projects.length > 200) {
    return NextResponse.json({ error: "max 200 projects per call" }, { status: 400, headers: corsHeaders });
  }

  type CleanInput = {
    slug: string;
    githubFullName: string;
    name: string;
    tags: string[] | null;
    primaryLanguage: string | null;
    localPath: string | null;
  };
  const cleaned: CleanInput[] = [];
  for (const p of body.projects) {
    const slug = (p.slug ?? "").toString().trim();
    const gfn = (p.githubFullName ?? "").toString().trim();
    if (!SLUG_RE.test(slug)) {
      return NextResponse.json({ error: `invalid slug: ${slug.slice(0, 30)}` }, { status: 400, headers: corsHeaders });
    }
    if (!REPO_RE.test(gfn)) {
      return NextResponse.json({ error: `invalid githubFullName: ${gfn.slice(0, 50)} (want owner/name)` }, { status: 400, headers: corsHeaders });
    }
    const tags = Array.isArray(p.tags)
      ? Array.from(new Set(p.tags.map(normaliseTag).filter((t): t is string => t !== null))).slice(0, 30)
      : null;
    const lang = typeof p.primaryLanguage === "string" && p.primaryLanguage.trim().length > 0
      ? p.primaryLanguage.trim().slice(0, 40)
      : null;
    const lp = typeof p.localPath === "string" ? p.localPath.trim() : "";
    const localPath = lp.length > 0 && lp.length <= 512 && !lp.startsWith("github:")
      && (lp.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(lp))
      ? lp
      : null;
    cleaned.push({
      slug,
      githubFullName: gfn,
      name: (() => {
        const raw = typeof p.name === "string" ? p.name.trim() : "";
        if (raw.length > 0 && !isGenericName(raw)) return raw.slice(0, 80);
        return (gfn.split("/").pop() || slug).slice(0, 80);
      })(),
      tags,
      primaryLanguage: lang,
      localPath,
    });
  }

  const existing = await db
    .select({
      id: schema.projectProfiles.id,
      slug: schema.projectProfiles.slug,
      githubFullName: schema.projectProfiles.githubFullName,
    })
    .from(schema.projectProfiles)
    .where(eq(schema.projectProfiles.userId, auth.userId));

  const gfnKey = (g: string | null | undefined) => (g ?? "").trim().toLowerCase();
  const byGfn = new Map<string, { id: number; slug: string }>();
  const bySlug = new Map<string, { id: number; gfn: string | null }>();
  for (const r of existing) {
    if (r.githubFullName) byGfn.set(gfnKey(r.githubFullName), { id: r.id, slug: r.slug });
    bySlug.set(r.slug, { id: r.id, gfn: r.githubFullName ?? null });
  }
  const freeSlug = (want: string, owner: string, selfId: number | null): string => {
    const taken = (s: string) => { const row = bySlug.get(s); return !!row && row.id !== selfId; };
    if (!taken(want)) return want;
    const suffixed = `${want}-${owner}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
    return taken(suffixed) ? `${want}-${selfId ?? "x"}`.slice(0, 80) : suffixed;
  };

  const now = new Date();
  let created = 0;
  let updated = 0;
  for (const c of cleaned) {
    const tagsJson = c.tags && c.tags.length > 0 ? JSON.stringify(c.tags) : null;
    const path = `github:${c.githubFullName}`;
    const owner = c.githubFullName.split("/")[0] ?? "x";

    let target = byGfn.get(gfnKey(c.githubFullName)) ?? null;
    if (!target) {
      const s = bySlug.get(c.slug);
      if (s && !s.gfn) target = { id: s.id, slug: c.slug };
    }

    if (target) {
      const newSlug = freeSlug(c.slug, owner, target.id);
      await db
        .update(schema.projectProfiles)
        .set({
          slug: newSlug,
          name: c.name,
          githubFullName: c.githubFullName,
          path,
          ...(tagsJson ? { tags: tagsJson } : {}),
          ...(c.primaryLanguage ? { primaryLanguage: c.primaryLanguage } : {}),
          ...(c.localPath ? { localPath: c.localPath } : {}),
          updatedAt: now,
        })
        .where(eq(schema.projectProfiles.id, target.id));
      if (newSlug !== target.slug) bySlug.delete(target.slug);
      bySlug.set(newSlug, { id: target.id, gfn: c.githubFullName });
      byGfn.set(gfnKey(c.githubFullName), { id: target.id, slug: newSlug });
      updated++;
    } else {
      const slug = freeSlug(c.slug, owner, null);
      const inserted = await db.insert(schema.projectProfiles).values({
        userId: auth.userId,
        slug,
        path,
        name: c.name,
        githubFullName: c.githubFullName,
        profileHash: "pending-loader",
        active: true,
        included: true,
        sensitivity: "low",
        llmProvider: "auto",
        ...(tagsJson ? { tags: tagsJson } : {}),
        ...(c.primaryLanguage ? { primaryLanguage: c.primaryLanguage } : {}),
        ...(c.localPath ? { localPath: c.localPath } : {}),
        updatedAt: now,
      }).returning({ id: schema.projectProfiles.id });
      const newId = inserted[0]?.id ?? -1;
      bySlug.set(slug, { id: newId, gfn: c.githubFullName });
      byGfn.set(gfnKey(c.githubFullName), { id: newId, slug });
      created++;
    }
  }

  return NextResponse.json(
    { ok: true, created, updated, total: cleaned.length },
    { headers: corsHeaders },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}
