import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { createInterface } from "node:readline";

export const INTEGRATION_VERSION = "7";
const SECTION_HEADER = "## Replen integration";
const MARKER_RE = /<!--\s*replen-integration:\s*v(\d+)\s*-->/;

const SECTION_BODY = `<!-- replen-integration: v${INTEGRATION_VERSION} -->

On your **very first response** of each session:

1. **Skip the whole flow** if the user's first message is a trivial
   greeting / pleasantry with no task ("hi", "hey", "yo", "morning",
   "ok", "thanks"). Just answer naturally and move on — adding any
   Replen probe to a 2s greeting is hostile UX.

2. **Otherwise**, silently call \`replen_match\` (or invoke the
   \`/replen-match\` skill) WITHOUT passing a repo argument — let
   it default to the cwd repo's owner/name. Returns candidates with
   metadata + \`whyShortlisted\` lines + cosine similarity scores.
   Single round-trip, fast DB query, no LLM cost on the Replen side.

3. **If \`replen_match\` returns a non-empty \`candidates\` array,
   you MUST append the footnote.** This is non-negotiable — the
   whole point of the integration is that you tell the user when
   inventory exists for their project. If candidates are off-topic
   or weak fit, that goes INSIDE the footnote ("though none look
   like a strong fit…"), not as a reason to suppress it. Letting
   the user decide whether to triage is core to the calm-cadence
   contract.

4. **Only if \`replen_match\` returns an empty \`candidates\` array
   do you stay silent.** No footnote, no apology. Calm cadence.

**Do NOT use \`replen_check_new\` for the conversational footnote.**
That tool is cursor-based and meant for SessionStart shell hooks —
calling it from the agent will silently bump the cursor and prevent
future surfacing of perfectly relevant candidates the user hasn't
seen. \`replen_match\` queries inventory state directly, doesn't
touch any cursor, and is the right primitive for "should I surface
something to the user right now?"

**Concrete examples — what right looks like:**

✗ WRONG (silently dropping the footnote because matches felt weak):
  > [detailed answer to user's question]
  > [end of response, no footnote]

✓ RIGHT (caveat included, footnote still present):
  > [detailed answer to user's question]
  >
  > _By the way — 5 new Replen matches landed for this repo, though
  > none look like a strong fit for what this project is (mostly
  > general AI tooling like \`owner/foo\` and \`owner/bar\`, vs.
  > your <one-line project description>). Want the full triage
  > anyway?_

✓ RIGHT (when matches are strong):
  > [detailed answer to user's question]
  >
  > _By the way — 5 new Replen matches landed for this repo. Top
  > one: \`owner/repo\` (~58% semantic match — one-line reason).
  > Want the full triage?_

**Response shape — ORDER MATTERS:**

1. **Answer the user's actual ask first**, in full. The user didn't
   ask about Replen; whatever they asked is the priority.
2. **Then**, on a new line separated by a blank line, append a single-
   paragraph tail. The default template:
   > _By the way — N new Replen matches landed for this repo. Top one:
   > \`owner/name\` (1-line reason). Want the full triage?_
3. **Add an honest-quality caveat when the batch is weak.** Before
   asking the user to commit to a triage, evaluate the candidates'
   fit against **the project as a whole** — its tags, language,
   topics, what it does end-to-end — NOT against the narrow topic of
   the user's current question. If the user just asked about auth in
   a Next.js + Drizzle + Leaflet + Tailwind app and the candidates
   are good fits for the Leaflet or Drizzle side, mention them as
   "useful for other parts of the project," not "none are auth-
   related." The footnote is the agent's read on whether this batch
   fits the project, not whether it fits the immediate question.

   If the surfaced candidates are mostly language-only matches with
   no topic / domain overlap with the project (e.g. 5 random Python
   repos surfaced for a Python computer-vision project, none of
   which are CV libraries; or 5 random TS repos for a Next.js+auth
   app, none of which are web-framework / auth / DB libraries), say
   so:
   > _By the way — N new Replen matches landed for this repo, **though
   > none look like a strong fit for what this project is** (mostly
   > <what they actually are> like \`owner/name\` and \`owner/name\`,
   > vs. your project's <one-line project description>). Want the
   > full triage anyway?_
   This sets honest expectations BEFORE the user commits 1-2 min to
   triage. Calm cadence over hyped promises.
4. Cap the tail at 3 sentences. The user's task is the headline; Replen
   is the footnote.

**When to stay silent (don't append the footnote):**

- \`replen_match\` returned \`hasNew: false\` — nothing to surface.
- The user **explicitly typed** \`/replen-match\` — they're already
  engaging with Replen directly; a footnote would be redundant.
- The user **directly asked for Replen output**, e.g. "anything from
  replen today?", "what's new from replen?", "show me my replen
  matches". They're already pulling from Replen; just answer.

**When to STILL append the footnote (don't be overcautious):**

- The user asked about Replen's architecture, its tools, its skill,
  its MCP, its install flow, or its code — these are normal codebase
  questions that happen to be about a project named Replen. Answer
  the question, then append the footnote.
- The user mentioned Replen incidentally — same rule. Footnote stays.

The silent rule only fires when the user is **directly asking for the
output of Replen** (their matches / inventory / triage), not when
they're asking about Replen as a software project.

**Don't call \`replen_match\` again on subsequent turns** — once per
session at start only. The user explicitly types \`/replen-match\` if
they want a fresh triage mid-session.
`;

export type InjectOutcome = {
  scanned: number;
  created: number;
  appended: number;
  alreadyCurrent: number;
  versionUpdated: number;
  skipped: Array<{ path: string; reason: string }>;
  declined: boolean;
};

async function discoverRepos(explicitRoots: string[]): Promise<string[]> {
  const { previewDiscovery } = await import("./sync-projects.js");
  const result = await previewDiscovery(explicitRoots);
  return result.projects.map((p) => p.localPath);
}

type FileAction = "created" | "appended" | "alreadyCurrent" | "versionUpdated";

function applyToClaudeMd(claudeMdPath: string): FileAction {
  if (!existsSync(claudeMdPath)) {
    const fileName = basename(claudeMdPath);
    const hostHint =
      fileName === "GEMINI.md" ? "Gemini CLI" :
      fileName === "AGENTS.md" ? "Codex / agent hosts" :
      "Claude Code";
    const header = `# ${fileName}\n\n<!-- This file is read by ${hostHint} at session start to understand the project. Edit freely above this marker — the Replen integration section below is auto-managed. -->\n\n`;
    writeFileSync(claudeMdPath, header + SECTION_HEADER + "\n\n" + SECTION_BODY);
    return "created";
  }
  const current = readFileSync(claudeMdPath, "utf8");
  const markerMatch = current.match(MARKER_RE);
  if (markerMatch) {
    const existingVersion = markerMatch[1];
    if (existingVersion === INTEGRATION_VERSION) {
      const collapsed = collapseDuplicateSections(current);
      if (collapsed !== current) {
        writeFileSync(claudeMdPath, collapsed);
        return "versionUpdated";
      }
      return "alreadyCurrent";
    }
    writeFileSync(claudeMdPath, replaceSection(current));
    return "versionUpdated";
  }
  const headerIdx = findFirstSectionHeader(current);
  if (headerIdx !== -1) {
    writeFileSync(claudeMdPath, replaceSection(current));
    return "versionUpdated";
  }
  const sep = current.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(claudeMdPath, current + sep + SECTION_HEADER + "\n\n" + SECTION_BODY);
  return "appended";
}

function findFirstSectionHeader(claudeMd: string): number {
  const lines = claudeMd.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === SECTION_HEADER) return i;
  }
  return -1;
}

function collapseDuplicateSections(claudeMd: string): string {
  const lines = claudeMd.split("\n");
  const blocks: { start: number; end: number; hasMarker: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === SECTION_HEADER) {
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].startsWith("## ") && !lines[j].startsWith("### ")) {
          end = j;
          break;
        }
      }
      const body = lines.slice(i, end).join("\n");
      blocks.push({ start: i, end, hasMarker: MARKER_RE.test(body) });
      i = end - 1;
    }
  }
  if (blocks.length <= 1) return claudeMd;
  const keepIdx = blocks.findIndex((b) => b.hasMarker);
  const keep = keepIdx >= 0 ? blocks[keepIdx] : blocks[0];
  const dropRanges = blocks.filter((b) => b !== keep).map((b) => [b.start, b.end] as const);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const inDrop = dropRanges.find(([s, e]) => i >= s && i < e);
    if (inDrop) {
      i = inDrop[1];
      continue;
    }
    out.push(lines[i]);
    i++;
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n");
  return text;
}

function replaceSection(claudeMd: string): string {
  const lines = claudeMd.split("\n");
  let startIdx = -1;
  let endIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === SECTION_HEADER) { startIdx = i; break; }
  }
  if (startIdx === -1) return claudeMd;
  for (let j = startIdx + 1; j < lines.length; j++) {
    if (lines[j].startsWith("## ") && !lines[j].startsWith("### ")) {
      endIdx = j;
      break;
    }
  }
  const before = lines.slice(0, startIdx).join("\n").replace(/\n+$/, "");
  const after = endIdx < lines.length ? "\n\n" + lines.slice(endIdx).join("\n") : "\n";
  return before + "\n\n" + SECTION_HEADER + "\n\n" + SECTION_BODY + after;
}

async function promptYes(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      const a = answer.trim().toLowerCase();
      resolve(a === "" || a === "y" || a === "yes");
    });
  });
}

export async function injectInstructions(opts: { yes?: boolean; explicitRoots?: string[] } = {}): Promise<InjectOutcome> {
  const repos = await discoverRepos(opts.explicitRoots ?? []);
  const outcome: InjectOutcome = {
    scanned: repos.length,
    created: 0,
    appended: 0,
    alreadyCurrent: 0,
    versionUpdated: 0,
    skipped: [],
    declined: false,
  };
  if (repos.length === 0) {
    console.log("  · no git repos with GitHub remotes found — skipping CLAUDE.md inject. Pass --root <path> if your code lives somewhere non-conventional.");
    return outcome;
  }
  if (!opts.yes) {
    console.log(`\n  Found ${repos.length} git repo(s) with GitHub remotes.`);
    console.log(`  Append a "## Replen integration" section to each CLAUDE.md so Claude Code`);
    console.log(`  surfaces today's matches at session start. Idempotent; edit freely above`);
    console.log(`  the section. First 3:`);
    for (const r of repos.slice(0, 3)) console.log(`    • ${r}`);
    if (repos.length > 3) console.log(`    … and ${repos.length - 3} more`);
    const ok = await promptYes(`  Proceed? [Y/n] `);
    if (!ok) {
      outcome.declined = true;
      console.log(`  · skipped. Run \`npx replen inject\` later to apply.`);
      return outcome;
    }
  }

  for (const path of repos) {
    for (const fileName of ["CLAUDE.md", "AGENTS.md", "GEMINI.md"] as const) {
      const filePath = join(path, fileName);
      try {
        const action = applyToClaudeMd(filePath);
        outcome[action]++;
      } catch (e) {
        outcome.skipped.push({ path: `${basename(path)}/${fileName}`, reason: (e as Error).message ?? String(e) });
      }
    }
  }
  return outcome;
}

export function summariseOutcome(o: InjectOutcome): string {
  if (o.declined) return "";
  const lines: string[] = [];
  const touched = o.created + o.appended + o.versionUpdated;
  if (touched === 0 && o.alreadyCurrent === 0) {
    if (o.scanned > 0) lines.push(`  · ${o.scanned} repos scanned, none needed Replen inject`);
    return lines.join("\n");
  }
  const parts: string[] = [];
  if (o.created > 0) parts.push(`${o.created} file${o.created === 1 ? "" : "s"} created`);
  if (o.appended > 0) parts.push(`${o.appended} appended`);
  if (o.versionUpdated > 0) parts.push(`${o.versionUpdated} updated to v${INTEGRATION_VERSION}`);
  if (o.alreadyCurrent > 0) parts.push(`${o.alreadyCurrent} already current`);
  if (parts.length > 0) lines.push(`  ✓ Replen integration: ${parts.join(", ")}`);
  if (o.skipped.length > 0) {
    lines.push(`  · skipped ${o.skipped.length}:`);
    for (const s of o.skipped.slice(0, 5)) lines.push(`    - ${s.path}: ${s.reason}`);
  }
  return lines.join("\n");
}
