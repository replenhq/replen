import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { parseStoredFacetEmbeddings, parseStoredEmbedding, cosineSimilarity, normalizeVec } from "../lib/embeddings";
import { deriveProductKey } from "../projects/product-key";
import { louvain } from "./community";
import { type Modality, type Provenance } from "../projects/modality";
import { isCodeFacet } from "../projects/immersion";
import { isNoiseFacetLabel, isGenericProbeFacetLabel } from "../projects/doc-sections";
import { type NodeKind, type EdgeKind, validateNode, validateEdge } from "./ontology";
import { parseTechSummaryDeps } from "../fetchers/stack-watch/registry";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const ADJ_LO = Math.max(0, parseFloat(process.env.REPLEN_GRAPH_ADJ_LO ?? "0.50"));
const ADJ_HI = Math.min(1, parseFloat(process.env.REPLEN_GRAPH_ADJ_HI ?? "0.88"));
const ADJ_MAX_NEIGHBOURS = Math.max(1, parseInt(process.env.REPLEN_GRAPH_ADJ_MAX ?? "6", 10) || 6);
const RELATES_MIN = Math.max(0, parseFloat(process.env.REPLEN_GRAPH_RELATES_MIN ?? "0.55"));
const VAULT_MERGE_MIN = Math.min(1, Math.max(0.6, parseFloat(process.env.REPLEN_GRAPH_VAULT_MERGE_MIN ?? "0.80")));

function looksLikeCodeUnit(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  if (t.includes("/") || t.includes("\\") || t.includes("::") || t.includes("#")) return true;
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|c|cc|cpp|cxx|h|hpp|cs|php|kt|kts|swift|scala|sql|sh|vue|svelte|json|ya?ml|toml)$/i.test(t);
}

type NodeDraft = { kind: NodeKind; nodeKey: string; label: string; data: Record<string, unknown> };
type EdgeDraft = { kind: EdgeKind; srcKey: string; dstKey: string; weight: number | null; data: Record<string, unknown> };
const nk = (kind: string, key: string) => `${kind} ${key}`;

export type GraphBuildResult = { built: boolean; nodeCount: number; edgeCount: number; hash: string; reason: string };

export async function buildUserGraph(userId: number, opts: { force?: boolean } = {}): Promise<GraphBuildResult> {
  const projects = await db
    .select()
    .from(schema.projectProfiles)
    .where(and(
      eq(schema.projectProfiles.userId, userId),
      eq(schema.projectProfiles.active, true),
      eq(schema.projectProfiles.included, true),
    ));

  const nodes = new Map<string, NodeDraft>();
  const edges: EdgeDraft[] = [];
  const addNode = (n: NodeDraft) => { if (!nodes.has(nk(n.kind, n.nodeKey))) nodes.set(nk(n.kind, n.nodeKey), n); };

  const capVec = new Map<string, { sum: number[]; n: number }>();
  const capModality = new Map<string, Set<Modality>>();
  const rawFacets: Array<{ slug: string; key: string; label: string; vec: number[]; modality: Modality[]; provenance: Provenance; paths: string[] }> = [];
  const capCanon = new Map<string, string>();
  const capAliases = new Map<string, string[]>();

  const dropNames = new Set<string>();
  for (const p of projects) {
    for (const s of [p.slug, p.name, p.githubFullName?.split("/")[1]]) {
      if (!s) continue;
      const n = norm(s);
      if (n) dropNames.add(n);
    }
  }

  const curations = await db.select().from(schema.capabilityCurations)
    .where(eq(schema.capabilityCurations.userId, userId));
  const curationByKey = new Map(curations.map((c) => [c.normLabel, c]));
  const toolPrefRows = await db.select().from(schema.toolPrefs)
    .where(eq(schema.toolPrefs.userId, userId));
  const toolPrefByKey = new Map(toolPrefRows.map((t) => [t.tool, t]));

  const projCentroid = new Map<string, number[] | null>();
  const projCaps = new Map<string, Set<string>>();
  const productMembers = new Map<string, string[]>();
  for (const p of projects) {
    addNode({ kind: "project", nodeKey: p.slug, label: p.name ?? p.slug, data: { slug: p.slug, name: p.name, githubFullName: p.githubFullName } });
    projCentroid.set(p.slug, parseStoredEmbedding(p.embedding ?? null));

    const productKey = p.productKey ?? deriveProductKey(p.githubFullName);
    if (productKey) (productMembers.get(productKey) ?? productMembers.set(productKey, []).get(productKey)!).push(p.slug);

    let versions: Record<string, string> = {};
    try { versions = p.depVersions ? JSON.parse(p.depVersions) : {}; } catch { }
    const toolNames = new Set<string>([...parseTechSummaryDeps(p.techSummary), ...Object.keys(versions).map((k) => k.toLowerCase())]);
    for (const dep of [...toolNames].slice(0, 60)) {
      const key = dep.toLowerCase();
      if (!key || key.length < 2) continue;
      const pref = toolPrefByKey.get(key);
      addNode({
        kind: "tool", nodeKey: key, label: dep,
        data: { name: dep, ...(pref?.plan ? { plan: pref.plan } : {}), ...(pref?.migrateOff ? { migrateOff: true } : {}) },
      });
      edges.push({
        kind: "USES", srcKey: nk("project", p.slug), dstKey: nk("tool", key),
        weight: null, data: versions[dep] ? { version: versions[dep] } : {},
      });
    }

    for (const f of parseStoredFacetEmbeddings(p.facetEmbeddings ?? null)) {
      if (isCodeFacet(f)) continue;
      let label = f.label;
      let provenance = (f.provenance ?? "inferred") as Provenance;
      const rule = curationByKey.get(norm(label));
      if (rule) {
        if (rule.action === "delete") continue;
        if ((rule.action === "rename" || rule.action === "merge") && rule.target) label = rule.target;
        if (rule.action === "confirm") provenance = "grounded";
      }
      const key = norm(label);
      if (!key) continue;
      if (looksLikeCodeUnit(label)) continue;
      if (isNoiseFacetLabel(label) || dropNames.has(key)) continue;
      if (provenance === "ambiguous") continue;
      rawFacets.push({ slug: p.slug, key, label, vec: f.vec, modality: f.modality ?? [], provenance, paths: f.paths ?? [] });
    }
  }

  for (const [productKey, members] of productMembers) {
    if (members.length < 2) continue;
    addNode({ kind: "product", nodeKey: productKey, label: productKey, data: { key: productKey, repoCount: members.length } });
    for (const slug of members) edges.push({ kind: "MEMBER_OF", srcKey: nk("project", slug), dstKey: nk("product", productKey), weight: null, data: {} });
  }

  type VaultConceptAgg = { title: string; groundsTags: Set<string>; links: Map<string, string | undefined>; projects: Set<string> };
  const vaultConcepts = new Map<string, VaultConceptAgg>();
  const vaultMergeHint = new Set<string>();
  for (const p of projects) {
    if (!p.summaryJson) continue;
    let vc: unknown;
    try { vc = (JSON.parse(p.summaryJson) as { vaultConcepts?: unknown }).vaultConcepts; } catch { continue; }
    if (!Array.isArray(vc)) continue;
    for (const c of vc) {
      if (!c || typeof c !== "object") continue;
      const cc = c as { title?: unknown; grounds?: unknown; links?: unknown };
      if (typeof cc.title !== "string") continue;
      const title = cc.title.trim();
      const tkey = norm(title);
      if (!tkey || looksLikeCodeUnit(title)) continue;
      const agg = vaultConcepts.get(tkey) ?? { title, groundsTags: new Set<string>(), links: new Map<string, string | undefined>(), projects: new Set<string>() };
      agg.projects.add(p.slug);
      if (Array.isArray(cc.grounds)) for (const g of cc.grounds) { if (typeof g === "string" && norm(g)) agg.groundsTags.add(norm(g)); }
      if (Array.isArray(cc.links)) for (const l of cc.links) {
        if (!l || typeof l !== "object") continue;
        const ll = l as { to?: unknown; rel?: unknown };
        if (typeof ll.to !== "string" || looksLikeCodeUnit(ll.to)) continue;
        const toKey = norm(ll.to);
        if (!toKey) continue;
        if (!agg.links.has(toKey)) agg.links.set(toKey, typeof ll.rel === "string" ? ll.rel : undefined);
      }
      vaultConcepts.set(tkey, agg);
    }
  }
  for (const agg of vaultConcepts.values()) {
    for (const [toKey, rel] of agg.links) {
      if (rel !== "same-as") continue;
      const other = vaultConcepts.get(toKey);
      if (!other) continue;
      for (const a of agg.groundsTags) for (const b of other.groundsTags) {
        if (a === b) continue;
        vaultMergeHint.add(a < b ? `${a}|${b}` : `${b}|${a}`);
      }
    }
  }

  const MERGE_MIN = Math.min(1, Math.max(0.85, parseFloat(process.env.REPLEN_GRAPH_MERGE_MIN ?? "0.92")));
  const MERGE_LEX_MIN = Math.min(1, Math.max(0.7, parseFloat(process.env.REPLEN_GRAPH_MERGE_LEX_MIN ?? "0.78")));
  const labelsSimilar = (a: string, b: string): boolean => {
    const ta = a.split(" ").filter(Boolean);
    const tb = b.split(" ").filter(Boolean);
    const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
    return short.every((s) => long.some((l) => {
      if (s === l) return true;
      const [p, w] = s.length <= l.length ? [s, l] : [l, s];
      return p.length >= 3 && w.startsWith(p);
    }));
  };
  {
    const keyAgg = new Map<string, { sum: number[]; n: number; projects: Set<string>; label: string }>();
    for (const f of rawFacets) {
      const acc = keyAgg.get(f.key) ?? { sum: new Array(f.vec.length).fill(0), n: 0, projects: new Set<string>(), label: f.label };
      for (let i = 0; i < f.vec.length; i++) acc.sum[i] += f.vec[i];
      acc.n++; acc.projects.add(f.slug);
      keyAgg.set(f.key, acc);
    }
    const keys = [...keyAgg.keys()];
    const centroid = new Map(keys.map((k) => { const a = keyAgg.get(k)!; return [k, normalizeVec(a.sum.map((x) => x / a.n))] as const; }));
    const parent = new Map(keys.map((k) => [k, k]));
    const find = (k: string): string => { let r = k; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(k, r); return r; };
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const cos = cosineSimilarity(centroid.get(keys[i])!, centroid.get(keys[j])!);
        if (!Number.isFinite(cos)) continue;
        const vaultPair = keys[i] < keys[j] ? `${keys[i]}|${keys[j]}` : `${keys[j]}|${keys[i]}`;
        const isDup = cos >= MERGE_MIN
          || (cos >= MERGE_LEX_MIN && labelsSimilar(keys[i], keys[j]))
          || (cos >= VAULT_MERGE_MIN && vaultMergeHint.has(vaultPair));
        if (isDup) {
          const ri = find(keys[i]); const rj = find(keys[j]);
          if (ri !== rj) parent.set(rj, ri);
        }
      }
    }
    const groups = new Map<string, string[]>();
    for (const k of keys) { const r = find(k); (groups.get(r) ?? groups.set(r, []).get(r)!).push(k); }
    for (const members of groups.values()) {
      if (members.length < 2) { capCanon.set(members[0], members[0]); continue; }
      const canonical = members.slice().sort((a, b) =>
        (keyAgg.get(b)!.projects.size - keyAgg.get(a)!.projects.size) ||
        (keyAgg.get(a)!.label.length - keyAgg.get(b)!.label.length))[0];
      for (const m of members) {
        capCanon.set(m, canonical);
        if (m !== canonical) {
          const aliases = capAliases.get(canonical) ?? [];
          if (!aliases.includes(keyAgg.get(m)!.label)) aliases.push(keyAgg.get(m)!.label);
          capAliases.set(canonical, aliases);
        }
      }
    }
    const PROV_ORDER: Record<string, number> = { grounded: 3, extracted: 2, inferred: 1, ambiguous: 0 };
    const hasCapEdge = new Map<string, EdgeDraft>();
    for (const f of rawFacets) {
      const ckey = capCanon.get(f.key) ?? f.key;
      const canonicalLabel = keyAgg.get(ckey)!.label;
      addNode({ kind: "capability", nodeKey: ckey, label: canonicalLabel, data: { label: canonicalLabel } });
      const caps = projCaps.get(f.slug) ?? new Set<string>();
      caps.add(ckey); projCaps.set(f.slug, caps);
      const ek = `${f.slug}|${ckey}`;
      const existing = hasCapEdge.get(ek);
      const mergedPaths = [...new Set([...(existing ? (existing.data.paths as string[] | undefined) ?? [] : []), ...f.paths])];
      if (!existing || (PROV_ORDER[f.provenance] ?? 1) > (PROV_ORDER[String(existing.data.provenance)] ?? 1)) {
        hasCapEdge.set(ek, {
          kind: "HAS_CAPABILITY", srcKey: nk("project", f.slug), dstKey: nk("capability", ckey),
          weight: 1, data: { provenance: f.provenance, modality: f.modality, ...(mergedPaths.length ? { paths: mergedPaths } : {}) },
        });
      } else if (mergedPaths.length && existing) {
        existing.data.paths = mergedPaths;
      }
      const acc = capVec.get(ckey) ?? { sum: new Array(f.vec.length).fill(0), n: 0 };
      for (let i = 0; i < f.vec.length; i++) acc.sum[i] += f.vec[i];
      acc.n += 1; capVec.set(ckey, acc);
      if (f.modality.length) { const s = capModality.get(ckey) ?? new Set<Modality>(); f.modality.forEach((m) => s.add(m)); capModality.set(ckey, s); }
    }
    edges.push(...hasCapEdge.values());
  }

  for (const [key, mods] of capModality) {
    const n = nodes.get(nk("capability", key));
    if (n) n.data.modality = [...mods];
  }
  for (const [key, aliases] of capAliases) {
    const n = nodes.get(nk("capability", key));
    if (n) n.data.aliases = aliases;
  }

  {
    const conceptGroundCaps = new Map<string, Set<string>>();
    for (const [tkey, agg] of vaultConcepts) {
      const caps = new Set<string>();
      for (const t of agg.groundsTags) {
        const canon = capCanon.get(t) ?? t;
        if (nodes.has(nk("capability", canon))) caps.add(canon);
      }
      if (caps.size === 0) continue;
      addNode({ kind: "concept", nodeKey: tkey, label: agg.title, data: { title: agg.title, projects: [...agg.projects] } });
      conceptGroundCaps.set(tkey, caps);
    }
    for (const [tkey, caps] of conceptGroundCaps) {
      for (const canon of caps) {
        edges.push({ kind: "GROUNDS", srcKey: nk("concept", tkey), dstKey: nk("capability", canon), weight: null, data: {} });
      }
    }
    const seenLink = new Set<string>();
    for (const [tkey, agg] of vaultConcepts) {
      if (!conceptGroundCaps.has(tkey)) continue;
      for (const [toKey, rel] of agg.links) {
        if (toKey === tkey || !conceptGroundCaps.has(toKey)) continue;
        const pair = tkey < toKey ? `${tkey}|${toKey}` : `${toKey}|${tkey}`;
        if (seenLink.has(pair)) continue;
        seenLink.add(pair);
        edges.push({ kind: "VAULT_LINK", srcKey: nk("concept", tkey), dstKey: nk("concept", toKey), weight: null, data: rel ? { rel } : {} });
      }
    }
  }

  const capKeys = [...capVec.keys()];
  const capCentroid = new Map<string, number[]>();
  for (const k of capKeys) { const a = capVec.get(k)!; capCentroid.set(k, normalizeVec(a.sum.map((x) => x / a.n))); }
  const capEdges: Array<{ a: string; b: string; w: number }> = [];
  for (let i = 0; i < capKeys.length; i++) {
    const a = capCentroid.get(capKeys[i])!;
    const neigh: Array<{ k: string; cos: number }> = [];
    for (let j = 0; j < capKeys.length; j++) {
      if (i === j) continue;
      const cos = cosineSimilarity(a, capCentroid.get(capKeys[j])!);
      if (Number.isFinite(cos) && cos >= ADJ_LO && cos <= ADJ_HI) neigh.push({ k: capKeys[j], cos });
    }
    neigh.sort((x, y) => y.cos - x.cos);
    for (const { k, cos } of neigh.slice(0, ADJ_MAX_NEIGHBOURS)) {
      if (capKeys[i] < k) { edges.push({ kind: "ADJACENT_TO", srcKey: nk("capability", capKeys[i]), dstKey: nk("capability", k), weight: cos, data: {} }); capEdges.push({ a: capKeys[i], b: k, w: cos }); }
    }
  }
  for (let i = 0; i < capKeys.length; i++) {
    const a = capCentroid.get(capKeys[i])!;
    for (let j = i + 1; j < capKeys.length; j++) {
      const cos = cosineSimilarity(a, capCentroid.get(capKeys[j])!);
      if (Number.isFinite(cos) && cos > ADJ_HI && cos < MERGE_MIN) {
        edges.push({ kind: "ADJACENT_TO", srcKey: nk("capability", capKeys[i]), dstKey: nk("capability", capKeys[j]), weight: cos, data: { nearDup: true } });
        capEdges.push({ a: capKeys[i], b: capKeys[j], w: cos });
      }
    }
  }

  {
    const capCoocc = new Map<string, number>();
    for (const caps of projCaps.values()) {
      const arr = [...caps];
      for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
        const key = arr[i] < arr[j] ? `${arr[i]}|${arr[j]}` : `${arr[j]}|${arr[i]}`;
        capCoocc.set(key, (capCoocc.get(key) ?? 0) + 0.5);
      }
    }
    const idx = new Map<string, number>(); capKeys.forEach((k, i) => idx.set(k, i));
    const cEdges: Array<{ a: number; b: number; w: number }> = [];
    for (const e of capEdges) cEdges.push({ a: idx.get(e.a)!, b: idx.get(e.b)!, w: e.w });
    for (const [pair, w] of capCoocc) { const [a, b] = pair.split("|"); if (idx.has(a) && idx.has(b)) cEdges.push({ a: idx.get(a)!, b: idx.get(b)!, w: Math.min(2, w) }); }
    const comm = louvain(capKeys.map((_, i) => i), cEdges);
    const capProjectCount = new Map<string, number>();
    for (const caps of projCaps.values()) for (const c of caps) capProjectCount.set(c, (capProjectCount.get(c) ?? 0) + 1);
    const capDegree = new Map<string, number>();
    for (const k of capKeys) capDegree.set(k, (capProjectCount.get(k) ?? 0));
    for (const e of capEdges) { capDegree.set(e.a, (capDegree.get(e.a) ?? 0) + 1); capDegree.set(e.b, (capDegree.get(e.b) ?? 0) + 1); }
    const commMembers = new Map<number, string[]>();
    capKeys.forEach((k, i) => { const c = comm.get(i)!; (commMembers.get(c) ?? commMembers.set(c, []).get(c)!).push(k); });
    const commName = new Map<number, string>();
    for (const [c, members] of commMembers) {
      const ranked = members.slice().sort((x, y) => (capDegree.get(y) ?? 0) - (capDegree.get(x) ?? 0));
      const labels = ranked.slice(0, 2).map((k) => nodes.get(nk("capability", k))?.label ?? k);
      commName.set(c, labels.join(" / "));
    }
    const waypoints = new Set(capKeys.slice().sort((x, y) => (capDegree.get(y) ?? 0) - (capDegree.get(x) ?? 0)).slice(0, Math.max(3, Math.ceil(capKeys.length * 0.08))));
    capKeys.forEach((k, i) => {
      const n = nodes.get(nk("capability", k)); if (!n) return;
      const c = comm.get(i)!;
      n.data.theme = c; n.data.themeName = commName.get(c) ?? ""; n.data.degree = capDegree.get(k) ?? 0; n.data.waypoint = waypoints.has(k);
    });
  }

  const slugs = projects.map((p) => p.slug);
  for (let i = 0; i < slugs.length; i++) {
    for (let j = i + 1; j < slugs.length; j++) {
      const a = projCentroid.get(slugs[i]); const b = projCentroid.get(slugs[j]);
      const shared = [...(projCaps.get(slugs[i]) ?? [])]
        .filter((c) => projCaps.get(slugs[j])?.has(c))
        .map((c) => nodes.get(nk("capability", c))?.label ?? c)
        .filter((label) => !isGenericProbeFacetLabel(label));
      const cos = a && b ? cosineSimilarity(a, b) : NaN;
      if ((Number.isFinite(cos) && cos >= RELATES_MIN) || shared.length >= 2) {
        edges.push({ kind: "RELATES_TO", srcKey: nk("project", slugs[i]), dstKey: nk("project", slugs[j]), weight: Number.isFinite(cos) ? cos : null, data: { sharedCaps: shared.slice(0, 12) } });
      }
    }
  }

  const projIdToSlug = new Map(projects.map((p) => [p.id, p.slug]));
  const events = await db
    .select({
      repoId: schema.triageEvents.repoId, projectId: schema.triageEvents.projectId,
      verdict: schema.triageEvents.verdict, score: schema.triageEvents.score,
      effortBand: schema.triageEvents.effortBand, oneLine: schema.triageEvents.oneLine,
      reasonCode: schema.triageEvents.reasonCode, matchedFacet: schema.triageEvents.matchedFacet,
      createdAt: schema.triageEvents.createdAt, id: schema.triageEvents.id,
    })
    .from(schema.triageEvents)
    .where(eq(schema.triageEvents.userId, userId));
  const latestEval = new Map<string, typeof events[number]>();
  const repoIds = new Set<number>();
  for (const e of events) {
    repoIds.add(e.repoId);
    const slug = e.projectId != null ? projIdToSlug.get(e.projectId) : null;
    const pkey = slug ?? "__global__";
    const k = `${pkey} ${e.repoId}`;
    const prev = latestEval.get(k);
    const at = e.createdAt?.getTime() ?? 0;
    if (!prev || at > (prev.createdAt?.getTime() ?? 0) || (at === (prev.createdAt?.getTime() ?? 0) && e.id > prev.id)) latestEval.set(k, e);
  }
  const insights = await db.select().from(schema.triageInsights)
    .where(eq(schema.triageInsights.userId, userId));
  for (const ins of insights) if (ins.viaCandidateRepoId != null) repoIds.add(ins.viaCandidateRepoId);
  const repoRows = repoIds.size
    ? await db.select({ id: schema.repos.id, owner: schema.repos.owner, name: schema.repos.name, stars: schema.repos.stars, url: schema.repos.url })
        .from(schema.repos)
    : [];
  const repoById = new Map(repoRows.filter((r) => repoIds.has(r.id)).map((r) => [r.id, r]));
  for (const [, e] of latestEval) {
    const repo = repoById.get(e.repoId);
    if (!repo) continue;
    const candKey = `${repo.owner}/${repo.name}`.toLowerCase();
    addNode({ kind: "candidate", nodeKey: candKey, label: `${repo.owner}/${repo.name}`, data: { fullName: `${repo.owner}/${repo.name}`, stars: repo.stars, url: repo.url } });
    const slug = e.projectId != null ? projIdToSlug.get(e.projectId) : null;
    if (slug) {
      edges.push({
        kind: "EVALUATED", srcKey: nk("project", slug), dstKey: nk("candidate", candKey), weight: e.score ?? null,
        data: { verdict: e.verdict, reasonCode: e.reasonCode, score: e.score, effort: e.effortBand, oneLine: e.oneLine, at: e.createdAt?.toISOString() ?? null },
      });
    }
    if (e.matchedFacet) {
      let facetLabel = e.matchedFacet;
      const rule = curationByKey.get(norm(facetLabel));
      let dropped = false;
      if (rule) {
        if (rule.action === "delete") dropped = true;
        else if ((rule.action === "rename" || rule.action === "merge") && rule.target) facetLabel = rule.target;
      }
      if (!dropped) {
        const rawKey = norm(facetLabel);
        const capKey = capCanon.get(rawKey) ?? rawKey;
        if (capKey && nodes.has(nk("capability", capKey))) edges.push({ kind: "FILLS", srcKey: nk("candidate", candKey), dstKey: nk("capability", capKey), weight: null, data: {} });
      }
    }
  }

  for (const ins of insights) {
    const kind = ins.kind === "boundary" ? "boundary" : "lesson";
    const key = `insight-${ins.id}`;
    addNode({ kind, nodeKey: key, label: ins.text.slice(0, 80), data: { id: ins.id, kind, text: ins.text, createdAt: ins.createdAt.toISOString() } });
    const slug = ins.appliesToProjectId != null ? projIdToSlug.get(ins.appliesToProjectId) : null;
    if (slug && projects.some((p) => p.slug === slug)) {
      edges.push({ kind: "INSIGHT_FOR", srcKey: nk("project", slug), dstKey: nk(kind, key), weight: null, data: {} });
    }
    if (ins.viaCandidateRepoId != null) {
      const repo = repoById.get(ins.viaCandidateRepoId);
      if (repo) {
        const candKey = `${repo.owner}/${repo.name}`.toLowerCase();
        if (!nodes.has(nk("candidate", candKey))) {
          addNode({ kind: "candidate", nodeKey: candKey, label: `${repo.owner}/${repo.name}`, data: { fullName: `${repo.owner}/${repo.name}`, stars: repo.stars, url: repo.url } });
        }
        edges.push({ kind: "FROM_CANDIDATE", srcKey: nk(kind, key), dstKey: nk("candidate", candKey), weight: null, data: {} });
      }
    }
  }

  const SUGGEST_WINDOW_DAYS = Math.max(1, parseInt(process.env.REPLEN_GRAPH_SUGGEST_DAYS ?? "30", 10) || 30);
  const suggestStates = await db.select().from(schema.userMatchState)
    .where(eq(schema.userMatchState.userId, userId));
  const triagedRepoIds = new Set(events.map((e) => e.repoId));
  const suggestCutoff = Date.now() - SUGGEST_WINDOW_DAYS * 86400e3;
  const projLangs = new Map<string, Set<string>>();
  for (const p of projects) {
    const langs = new Set<string>();
    try {
      const s = p.summaryJson ? JSON.parse(p.summaryJson) : null;
      for (const l of (s?.languageSignals?.detected ?? []) as unknown[]) if (typeof l === "string") langs.add(l.toLowerCase());
    } catch { }
    projLangs.set(p.slug, langs);
  }
  const eligibleSuggests = suggestStates.filter((s) => {
    if (s.status !== "surfaced" && s.status !== "starred") return false;
    if (s.projectId == null || triagedRepoIds.has(s.repoId)) return false;
    const at = (s.surfacedAt ?? s.actionAt)?.getTime() ?? 0;
    return at >= suggestCutoff;
  });
  if (eligibleSuggests.length) {
    const sRepoRows = await db.select({ id: schema.repos.id, owner: schema.repos.owner, name: schema.repos.name, stars: schema.repos.stars, url: schema.repos.url, license: schema.repos.license, primaryLanguage: schema.repos.primaryLanguage })
      .from(schema.repos);
    const sRepoById = new Map(sRepoRows.map((r) => [r.id, r]));
    const perProject = new Map<string, number>();
    let total = 0;
    for (const s of eligibleSuggests) {
      if (total >= 40) break;
      const repo = sRepoById.get(s.repoId);
      const slug = projIdToSlug.get(s.projectId!);
      if (!repo || !slug) continue;
      if ((perProject.get(slug) ?? 0) >= 6) continue;
      perProject.set(slug, (perProject.get(slug) ?? 0) + 1);
      total++;
      const fullName = `${repo.owner}/${repo.name}`;
      const lang = repo.primaryLanguage?.toLowerCase() ?? null;
      const copyleft = !!repo.license && /^(agpl|gpl|sspl)/i.test(repo.license) && !/^lgpl/i.test(repo.license);
      const langs = projLangs.get(slug) ?? new Set<string>();
      const projected = copyleft ? "clean-room build"
        : lang && langs.has(lang) ? "use as-is"
        : lang ? "port"
        : "cherry-pick";
      addNode({
        kind: "suggestion", nodeKey: fullName.toLowerCase(), label: fullName,
        data: { fullName, stars: repo.stars, url: repo.url, projected, starred: s.status === "starred" },
      });
      edges.push({
        kind: "SUGGESTED", srcKey: nk("project", slug), dstKey: nk("suggestion", fullName.toLowerCase()),
        weight: null, data: { status: s.status, projected },
      });
    }
  }

  const goalRows = await db.select().from(schema.capabilityGoals)
    .where(and(eq(schema.capabilityGoals.userId, userId), eq(schema.capabilityGoals.status, "active")));
  for (const g of goalRows) {
    const gKey = `goal-${g.id}`;
    addNode({
      kind: "goal", nodeKey: gKey, label: g.label,
      data: { goalId: g.id, label: g.label, descriptor: g.descriptor, projectSlug: g.projectSlug, createdAt: g.createdAt.toISOString() },
    });
    if (g.projectSlug && projects.some((p) => p.slug === g.projectSlug)) {
      edges.push({ kind: "GOAL_OF", srcKey: nk("project", g.projectSlug), dstKey: nk("goal", gKey), weight: null, data: {} });
    }
  }

  const MIN_DOMAIN_USERS = Math.max(2, parseInt(process.env.REPLEN_CATALOGUE_MIN_USERS ?? "2", 10) || 2);
  const DOMAIN_NODE_CAP = Math.max(10, parseInt(process.env.REPLEN_GRAPH_DOMAIN_CAP ?? "80", 10) || 80);
  const parseTags = (raw: string | null): string[] => {
    try { const a = JSON.parse(raw ?? "[]"); return Array.isArray(a) ? a.filter((t): t is string => typeof t === "string") : []; }
    catch { return []; }
  };
  const domainProjects = new Map<string, Set<string>>();
  for (const p of projects) {
    for (const t of parseTags(p.tags)) {
      const tag = t.trim().toLowerCase();
      if (!tag) continue;
      const s = domainProjects.get(tag) ?? new Set<string>();
      s.add(p.slug); domainProjects.set(tag, s);
    }
  }
  const crossUserDomain = new Map<string, number>();
  {
    const allTagRows = await db
      .select({ userId: schema.projectProfiles.userId, tags: schema.projectProfiles.tags, role: schema.users.role })
      .from(schema.projectProfiles)
      .leftJoin(schema.users, eq(schema.projectProfiles.userId, schema.users.id))
      .where(eq(schema.projectProfiles.active, true));
    const tagUsers = new Map<string, Set<number>>();
    for (const r of allTagRows) {
      if (r.role === "test" || r.userId == null) continue;
      for (const t of parseTags(r.tags)) {
        const tag = t.trim().toLowerCase(); if (!tag) continue;
        const s = tagUsers.get(tag) ?? new Set<number>(); s.add(r.userId); tagUsers.set(tag, s);
      }
    }
    for (const [tag, users] of tagUsers) if (users.size >= MIN_DOMAIN_USERS) crossUserDomain.set(tag, users.size);
  }
  const domainNodes = [...domainProjects.entries()]
    .filter(([tag, slugs]) => slugs.size >= 2 || crossUserDomain.has(tag))
    .sort((a, b) => (b[1].size - a[1].size) || ((crossUserDomain.get(b[0]) ?? 0) - (crossUserDomain.get(a[0]) ?? 0)))
    .slice(0, DOMAIN_NODE_CAP);
  const DOMAIN_DISPLAY_MIN = Math.max(5, MIN_DOMAIN_USERS + 3);
  for (const [tag, slugs] of domainNodes) {
    const crossUsers = crossUserDomain.get(tag);
    const displayCount = crossUsers && crossUsers >= DOMAIN_DISPLAY_MIN ? Math.floor(crossUsers / 5) * 5 : undefined;
    addNode({ kind: "domain", nodeKey: tag, label: tag, data: { tag, projectCount: slugs.size, ...(displayCount ? { crossUserUsers: displayCount } : {}) } });
    for (const slug of slugs) edges.push({ kind: "IN_DOMAIN", srcKey: nk("project", slug), dstKey: nk("domain", tag), weight: null, data: {} });
  }

  {
    const dKeys = domainNodes.map(([tag]) => tag);
    const dSlugs = new Map(domainNodes.map(([tag, s]) => [tag, s] as const));
    const dCooc: Array<{ a: string; b: string; w: number }> = [];
    for (let i = 0; i < dKeys.length; i++) {
      const ai = dSlugs.get(dKeys[i])!;
      const neigh: Array<{ k: string; w: number }> = [];
      for (let jx = 0; jx < dKeys.length; jx++) {
        if (i === jx) continue;
        const bj = dSlugs.get(dKeys[jx])!;
        let shared = 0; for (const s of ai) if (bj.has(s)) shared++;
        if (shared >= 2) neigh.push({ k: dKeys[jx], w: shared });
      }
      neigh.sort((x, y) => y.w - x.w);
      for (const { k, w } of neigh.slice(0, 6)) {
        if (dKeys[i] < k) {
          edges.push({ kind: "RELATED_DOMAIN", srcKey: nk("domain", dKeys[i]), dstKey: nk("domain", k), weight: w, data: { sharedProjects: w } });
          dCooc.push({ a: dKeys[i], b: k, w });
        }
      }
    }
    if (dKeys.length) {
      const didx = new Map<string, number>(); dKeys.forEach((k, i) => didx.set(k, i));
      const dEdges = dCooc.map((e) => ({ a: didx.get(e.a)!, b: didx.get(e.b)!, w: e.w }));
      const dcomm = louvain(dKeys.map((_, i) => i), dEdges);
      const members = new Map<number, string[]>();
      dKeys.forEach((k, i) => { const c = dcomm.get(i)!; (members.get(c) ?? members.set(c, []).get(c)!).push(k); });
      const themeName = new Map<number, string>();
      for (const [c, ms] of members) {
        const ranked = ms.slice().sort((x, y) => (dSlugs.get(y)!.size - dSlugs.get(x)!.size));
        themeName.set(c, ranked.slice(0, 2).join(" / "));
      }
      dKeys.forEach((k, i) => {
        const node = nodes.get(nk("domain", k));
        const c = dcomm.get(i);
        if (node && c != null) { node.data.theme = `d${c}`; node.data.themeName = themeName.get(c) ?? null; }
      });
    }
  }

  const hashInput = JSON.stringify({
    p: projects.map((p) => [p.slug, p.facetEmbeddings ? sha256(p.facetEmbeddings) : null, p.embeddingContentHash, p.productKey, p.depVersions ? sha256(p.depVersions) : null, p.techSummary ? sha256(p.techSummary) : null]).sort(),
    e: [...latestEval.values()].map((e) => [e.id, e.verdict, e.reasonCode]).sort(),
    s: eligibleSuggests.map((s) => [s.repoId, s.projectId, s.status]).sort(),
    c: curations.map((c) => [c.normLabel, c.action, c.target]).sort(),
    t: toolPrefRows.map((t) => [t.tool, t.plan, t.migrateOff]).sort(),
    g: goalRows.map((g) => [g.id, g.label, g.projectSlug]).sort(),
    d: [...domainProjects].filter(([, s]) => s.size >= 2).map(([tag, s]) => [tag, s.size]).sort(),
    i: insights.map((x) => [x.id, x.kind, x.appliesToProjectId, x.viaCandidateRepoId]).sort(),
    vc: [...vaultConcepts.values()]
      .map((a) => [norm(a.title), [...a.groundsTags].sort().join(","), [...a.links.entries()].map(([to, rel]) => `${to}:${rel ?? ""}`).sort().join(";")])
      .sort(),
  });
  const hash = sha256(hashInput);

  const meta = await db.select().from(schema.userGraphMeta).where(eq(schema.userGraphMeta.userId, userId)).get();
  if (!opts.force && meta?.contentHash === hash) {
    return { built: false, nodeCount: meta.nodeCount, edgeCount: meta.edgeCount, hash, reason: "unchanged" };
  }

  if (process.env.REPLEN_GRAPH_VALIDATE) {
    const warnings: string[] = [];
    for (const n of nodes.values()) warnings.push(...validateNode(n));
    for (const e of edges) {
      warnings.push(...validateEdge({ kind: e.kind, srcKind: nodes.get(e.srcKey)?.kind, dstKind: nodes.get(e.dstKey)?.kind, weight: e.weight }));
    }
    if (warnings.length) {
      console.warn(`[graph] ontology validation: ${warnings.length} warning(s) user=${userId}:\n  ${warnings.slice(0, 50).join("\n  ")}${warnings.length > 50 ? `\n  …+${warnings.length - 50} more` : ""}`);
    } else {
      console.log(`[graph] ontology validation: clean (${nodes.size} nodes, ${edges.length} edges) user=${userId}`);
    }
  }

  const now = new Date();
  const { nodeCount, edgeCount } = await db.transaction(async (tx) => {
    await tx.delete(schema.graphEdges).where(eq(schema.graphEdges.userId, userId));
    await tx.delete(schema.graphNodes).where(eq(schema.graphNodes.userId, userId));

    const keyToId = new Map<string, number>();
    for (const n of nodes.values()) {
      const ins = await tx.insert(schema.graphNodes)
        .values({ userId, kind: n.kind, nodeKey: n.nodeKey, label: n.label, data: JSON.stringify(n.data), updatedAt: now })
        .returning({ id: schema.graphNodes.id }).get();
      keyToId.set(nk(n.kind, n.nodeKey), ins.id);
    }
    let ec = 0;
    for (const e of edges) {
      const src = keyToId.get(e.srcKey); const dst = keyToId.get(e.dstKey);
      if (src == null || dst == null) continue;
      await tx.insert(schema.graphEdges).values({ userId, kind: e.kind, srcId: src, dstId: dst, weight: e.weight, data: JSON.stringify(e.data), updatedAt: now });
      ec++;
    }
    await tx.insert(schema.userGraphMeta)
      .values({ userId, contentHash: hash, nodeCount: keyToId.size, edgeCount: ec, builtAt: now })
      .onConflictDoUpdate({ target: schema.userGraphMeta.userId, set: { contentHash: hash, nodeCount: keyToId.size, edgeCount: ec, builtAt: now } });
    return { nodeCount: keyToId.size, edgeCount: ec };
  });

  return { built: true, nodeCount, edgeCount, hash, reason: opts.force ? "forced" : "changed" };
}
