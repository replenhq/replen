import { db, schema } from "../db/client";
import { desc, eq, inArray } from "drizzle-orm";
import type { UserConfig } from "../scheduler/user-config";
import { pickEmailProvider } from "./providers";
import { brandedEmail, listUnsubHeaders, C } from "./layout";
import { unsubscribeUrl, prefsUrl, dashboardUrl } from "../lib/unsub-sign";
import { escapeAttr as escapeAttrShared, escapeHref as escapeHrefShared, escapeHtml as escapeHtmlShared } from "./escape";

type Match = typeof schema.matches.$inferSelect;
type Repo = typeof schema.repos.$inferSelect;
type Project = typeof schema.projectProfiles.$inferSelect;

export async function sendDigestEmail(runId: number, userId: number, cfg: UserConfig) {
  const fromAddr = process.env.EMAIL_FROM_ADDRESS;
  const fromName = process.env.EMAIL_FROM_NAME ?? "Replen";
  const isMultiUser = (process.env.AUTH_MODE ?? "firebase") !== "solo";
  const account = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId)).get();
  const to = account?.email ?? (isMultiUser ? null : process.env.EMAIL_TO_ADDRESS);

  if (!fromAddr || !to) {
    console.warn(`[email] user=${userId} missing from-address or destination; skipping`);
    return false;
  }
  const provider = pickEmailProvider();
  if (!provider) {
    console.warn(`[email] user=${userId} no usable email provider configured; skipping`);
    return false;
  }

  const prefs = await db
    .select({ digestEnabled: schema.userSettings.digestEnabled })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .get();
  if (prefs && !prefs.digestEnabled) {
    console.log(`[email] user=${userId} digest disabled in preferences; skipping`);
    return false;
  }

  const matchesForRun = await db
    .select()
    .from(schema.matches)
    .where(eq(schema.matches.runId, runId))
    .orderBy(desc(schema.matches.relevanceScore));
  for (const m of matchesForRun) {
    if (m.userId !== null && m.userId !== userId) {
      throw new Error(`[email] cross-user leak detected for match ${m.id}`);
    }
  }

  if (matchesForRun.length === 0) {
    console.log("[email] no matches for this run; skipping");
    return false;
  }

  const actionableCount = matchesForRun.filter(
    (m) => m.relevance === "high" || m.relevance === "medium",
  ).length;
  if (actionableCount === 0) {
    console.log(`[email] user=${userId} ${matchesForRun.length} matches but none high/medium; skipping (calm cadence)`);
    return false;
  }

  const repoIds = [...new Set(matchesForRun.map((m) => m.repoId))];
  const repoMap = new Map<number, Repo>();
  if (repoIds.length > 0) {
    const rs = await db.select().from(schema.repos).where(inArray(schema.repos.id, repoIds));
    for (const r of rs) repoMap.set(r.id, r);
  }
  const projectIds = [...new Set(matchesForRun.map((m) => m.projectId).filter((id): id is number => id !== null))];
  const projectMap = new Map<number, Project>();
  if (projectIds.length > 0) {
    const ps = await db.select().from(schema.projectProfiles).where(inArray(schema.projectProfiles.id, projectIds));
    for (const p of ps) projectMap.set(p.id, p);
  }

  const resurfaceIds = [...new Set(matchesForRun.map((m) => m.resurfacedFromMatchId).filter((x): x is number => !!x))];
  const bookmarkDateById = new Map<number, Date>();
  if (resurfaceIds.length > 0) {
    const orig = await db
      .select({ id: schema.matches.id, createdAt: schema.matches.createdAt })
      .from(schema.matches)
      .where(inArray(schema.matches.id, resurfaceIds));
    for (const o of orig) bookmarkDateById.set(o.id, o.createdAt);
  }

  const html = renderHtml(matchesForRun, repoMap, projectMap, bookmarkDateById, userId);
  const text = renderText(matchesForRun, repoMap, projectMap);

  const subject = buildSubject(matchesForRun, repoMap, projectMap);

  const r = await provider.send({
    from: `"${fromName}" <${fromAddr}>`,
    to,
    subject,
    html,
    text,
    headers: listUnsubHeaders(unsubscribeUrl(userId, "digest")),
  });
  if (!r.ok) {
    console.error(`[email] user=${userId} send failed via ${provider.name}: ${r.error}`);
    return false;
  }
  return true;
}

function writeupBody(m: Match): string {
  return (m.writeupMd ?? "").split("\n\n- - -\n")[0]?.trim() || m.summary || "";
}

function buildSubject(matches: Match[], repos: Map<number, Repo>, projects: Map<number, Project>): string {
  const actionable = matches.filter((m) => m.relevance === "high" || m.relevance === "medium");
  const top = [...actionable].sort((a, b) => {
    if (a.relevance !== b.relevance) return a.relevance === "high" ? -1 : 1;
    return (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0);
  })[0];
  if (!top) return "Replen — new matches";
  const repo = repos.get(top.repoId);
  const projSlug = top.projectId ? projects.get(top.projectId)?.slug ?? null : null;
  const inProject = projSlug ? ` in ${projSlug}` : "";
  const more = actionable.length - 1;
  const moreSuffix = more > 0 ? ` + ${more} more` : "";
  const tierSuffix = ` (${top.relevance})`;

  if (top.discoveryMode === "prune" && top.prunedDepName) {
    const dep = top.prunedDepName;
    if (top.prunedDepAction === "replace" && top.prunedDepReplacement) {
      return `Replace ${dep} with ${top.prunedDepReplacement}${inProject}${moreSuffix}${tierSuffix}`;
    }
    if (top.prunedDepAction === "drop") {
      return `Drop ${dep}${inProject}${moreSuffix}${tierSuffix}`;
    }
  }
  const repoLabel = repo ? `${repo.owner}/${repo.name}` : "new match";
  return `${repoLabel}${inProject}${moreSuffix}${tierSuffix}`;
}

function relevanceColor(_rel: string): { bg: string; fg: string } {
  return { bg: C.raised, fg: C.dim };
}

function renderHtml(matches: Match[], repos: Map<number, Repo>, projects: Map<number, Project>, bookmarkDateById: Map<number, Date>, userId: number) {
  const grouped = new Map<string, Match[]>();
  for (const m of matches) {
    const key = m.projectId ? projects.get(m.projectId)?.slug ?? "_unknown" : "_general";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(m);
  }
  const ordered = [...grouped.entries()].sort((a, b) => {
    const aGen = a[0] === "_general" || a[0] === "_unknown";
    const bGen = b[0] === "_general" || b[0] === "_unknown";
    if (aGen !== bGen) return aGen ? 1 : -1;
    const sa = Math.max(...a[1].map((m) => m.relevanceScore ?? 0));
    const sb = Math.max(...b[1].map((m) => m.relevanceScore ?? 0));
    return sb - sa;
  });

  const today = new Date().toISOString().slice(0, 10);
  const totalMatches = matches.length;
  const highCount = matches.filter((m) => m.relevance === "high").length;
  const mediumCount = matches.filter((m) => m.relevance === "medium").length;
  const awarenessCount = matches.filter((m) => m.relevance === "general-awareness").length;
  const dashboard = dashboardUrl();

  const toc = ordered.map(([slug, list]) => {
    const best = Math.max(...list.map((m) => m.relevanceScore ?? 0));
    return `<li style="margin:2px 0"><a href="#${escapeAttr(slug)}" class="r-fg" style="color:${C.fg};text-decoration:underline">${escapeHtml(slug)}</a> <span class="r-dim" style="color:${C.dim};font-size:12px">· ${list.length} (best ${best})</span></li>`;
  }).join("");

  let body = "";
  for (const [slug, list] of ordered) {
    body += `<h2 id="${escapeAttr(slug)}" class="r-raised r-fg" style="margin-top:30px;padding:6px 10px;background:${C.raised};border-radius:6px;font-size:15px;color:${C.fg}">${escapeHtml(slug)} <span class="r-dim" style="color:${C.dim};font-weight:400;font-size:13px">· ${list.length} ${list.length === 1 ? "match" : "matches"}</span></h2>`;
    for (const m of list) {
      const r = repos.get(m.repoId);
      if (!r) continue;
      const c = relevanceColor(m.relevance);
      const writeupHtml = escapeHtml(writeupBody(m)).replace(/\n/g, "<br/>");
      const srcChip = m.sourceKind
        ? `<span class="r-raised r-dim" style="display:inline-block;background:${C.raised};color:${C.dim};border-radius:3px;padding:1px 6px;font-size:11px;margin-left:6px">via ${escapeHtml(m.sourceKind)}</span>`
        : "";
      let modeChip = "";
      if (m.discoveryMode === "re-checked" && m.resurfacedFromMatchId) {
        const bd = bookmarkDateById.get(m.resurfacedFromMatchId);
        const dateStr = bd ? bd.toISOString().slice(0, 10) : "earlier";
        modeChip = `<span class="r-raised r-dim" style="display:inline-block;background:${C.raised};color:${C.dim};border-radius:3px;padding:1px 6px;font-size:11px;margin-left:6px">Re-checked from your bookmarks — saved ${escapeHtml(dateStr)}</span>`;
      } else if (m.discoveryMode === "discovered") {
        modeChip = `<span class="r-raised r-dim" style="display:inline-block;background:${C.raised};color:${C.dim};border-radius:3px;padding:1px 6px;font-size:11px;margin-left:6px">Discovered</span>`;
      } else if (m.discoveryMode === "scouted" && m.matchedOutcome) {
        modeChip = `<span class="r-raised r-dim" style="display:inline-block;background:${C.raised};color:${C.dim};border-radius:3px;padding:1px 6px;font-size:11px;margin-left:6px">Scouted</span>`;
      }
      body += `
        <div class="r-raised" style="margin:14px 0;padding:14px;border:1px solid ${C.border};border-radius:8px;background:${C.raised}">
          <div style="display:block;margin-bottom:6px">
            <a href="${escapeHref(r.url)}" class="r-fg" style="font-size:15px;font-weight:600;color:${C.fg};text-decoration:underline">${escapeHtml(r.owner)}/${escapeHtml(r.name)}</a>
            <span class="r-raised r-dim" style="display:inline-block;background:${c.bg};color:${c.fg};border:1px solid ${C.border};border-radius:3px;padding:1px 6px;font-size:11px;font-weight:600;margin-left:6px">${escapeHtml(m.relevance)} ${m.relevanceScore ?? ""}</span>
            ${modeChip}
            ${srcChip}
          </div>
          <div class="r-dim" style="color:${C.dim};font-size:12px;margin-bottom:8px">${r.stars ?? 0}★ · ${escapeHtml(r.primaryLanguage ?? "?")} · ${escapeHtml(r.license ?? "no license")}</div>
          <div class="r-fg" style="line-height:1.6;font-size:14px;color:${C.fg}">${writeupHtml}</div>
        </div>`;
    }
  }

  const header = `
    <div style="border-bottom:1px solid ${C.border};padding-bottom:12px;margin-bottom:18px">
      <div class="r-dim" style="font-size:13px;color:${C.dim};letter-spacing:0.05em;text-transform:uppercase">${escapeHtml(today)}</div>
      <h1 class="r-fg" style="margin:6px 0 4px;font-size:22px;color:${C.fg}">${totalMatches} new ${totalMatches === 1 ? "match" : "matches"} today</h1>
      <div class="r-dim" style="color:${C.dim};font-size:13px">
        ${highCount > 0 ? `<span class="r-fg" style="color:${C.fg};font-weight:600">${highCount} high</span>` : ""}${highCount > 0 && (mediumCount + awarenessCount) > 0 ? " · " : ""}
        ${mediumCount > 0 ? `<span class="r-fg" style="color:${C.fg};font-weight:600">${mediumCount} medium</span>` : ""}${mediumCount > 0 && awarenessCount > 0 ? " · " : ""}
        ${awarenessCount > 0 ? `<span class="r-dim" style="color:${C.dim};font-weight:600">${awarenessCount} awareness</span>` : ""}
      </div>
    </div>
    ${toc ? `<details open style="margin-bottom:18px"><summary class="r-dim" style="cursor:pointer;font-size:13px;color:${C.dim};font-weight:600">Jump to project</summary><ul style="margin:8px 0 0;padding-left:20px;font-size:13px">${toc}</ul></details>` : ""}
  `;

  return brandedEmail({
    preheader: `${highCount} high${mediumCount ? ` · ${mediumCount} medium` : ""}${awarenessCount ? ` · ${awarenessCount} awareness` : ""}`,
    bodyHtml: `${header}${body}`,
    footer: {
      dashboardUrl: dashboard,
      prefsUrl: prefsUrl(),
      unsubscribeUrl: unsubscribeUrl(userId, "digest"),
    },
  });
}

const escapeAttr = escapeAttrShared;
const escapeHref = escapeHrefShared;

function renderText(matches: Match[], repos: Map<number, Repo>, projects: Map<number, Project>) {
  return matches
    .map((m) => {
      const r = repos.get(m.repoId);
      const p = m.projectId ? projects.get(m.projectId)?.slug ?? "_unknown" : "_general";
      return `[${p}] ${r?.owner}/${r?.name} (${m.relevance} ${m.relevanceScore ?? ""}, ${r?.stars ?? 0}★, ${r?.license ?? "no license"})\n${r?.url}\n\n${writeupBody(m)}`;
    })
    .join("\n\n- - -\n\n");
}

const escapeHtml = escapeHtmlShared;
