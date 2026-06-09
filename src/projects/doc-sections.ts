export type DocSection = { label: string; text: string };

const MAX_SECTIONS = Math.max(1, parseInt(process.env.REPLEN_DOC_MAX_SECTIONS ?? "8", 10) || 8);
const MIN_BODY_CHARS = 40;
const MAX_SECTION_CHARS = 7000;

const BOILERPLATE = /^(install\b|installation|usage|how to use|getting started|quick ?start|setup|set up|prerequisites?|requirements?|licen[sc]e|contributing|contribution|table of contents|contents|development|developing|testing|tests?|deployment|deploy(ing)?|building|build\b|ci\/cd|^ci$|faq|frequently asked|change ?log|roadmap|acknowledge?ments?|credits|authors?|maintainers?|contact|support|getting help|sponsors?|donate|funding|stars?|badges?|disclaimer|warranty|security policy|code of conduct|repo layout|repository layout|project structure|directory structure|file structure|folder structure|layout|status|replen tags|tags|overview|introduction|intro\b|about\b|summary|features?|configuration|config\b|commands?|environments?|env\b)/i;

const NEGATIVE = /(not in scope|out of scope|non.?goals?|what'?s not|anti.?patterns?|don'?t|do not|avoid|won'?t|limitations?|known issues?|caveats?|gotchas?|deprecated|exclusions?)/i;

const META_TOOLING = /(claude code|claude\b|\bmcp\b|model context protocol|cursor|copilot|\bagents?\b|subagents?|\bhooks?\b|slash commands?|\breplen\b|ai assistant|coding assistant|gemini|codex|\bllm instructions?\b)/i;

type RawSection = { heading: string; body: string };

function parseMarkdownSections(md: string): RawSection[] {
  const lines = md.split(/\r?\n/);
  const out: RawSection[] = [];
  let heading = "";
  let body: string[] = [];
  let inFence = false;
  const flush = () => {
    const b = body.join("\n").trim();
    if (heading || b) out.push({ heading, body: b });
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence ? line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/) : null;
    if (m) {
      flush();
      heading = m[2].trim();
      body = [];
    } else {
      body.push(line);
    }
  }
  flush();
  return out;
}

function cleanHeading(h: string): string {
  return h
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]/g, "")
    .replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, "")
    .replace(/:\s*$/, "")
    .trim()
    .slice(0, 60);
}

const norm = (s: string) => s.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

function sectionsFromDoc(md: string | null, preambleLabel: string, dropNames: Set<string>): DocSection[] {
  if (!md || !md.trim()) return [];
  const out: DocSection[] = [];
  for (const raw of parseMarkdownSections(md)) {
    const label = raw.heading ? cleanHeading(raw.heading) : preambleLabel;
    if (!label) continue;
    if (dropNames.has(norm(label))) continue;
    if (BOILERPLATE.test(label) || NEGATIVE.test(label) || META_TOOLING.test(label)) continue;
    const body = raw.body.trim();
    if (body.length < MIN_BODY_CHARS) continue;
    const metaHits = (body.match(META_TOOLING) ? (body.match(new RegExp(META_TOOLING, "gi"))?.length ?? 0) : 0);
    if (metaHits >= 3) continue;
    const text = `${label}. ${body}`.slice(0, MAX_SECTION_CHARS);
    out.push({ label, text });
  }
  return out;
}

export function extractDocSections(readmeMd: string | null, claudeMd: string | null, projectName?: string | null): DocSection[] {
  const dropNames = new Set<string>();
  if (projectName) {
    const n = norm(projectName);
    dropNames.add(n);
    dropNames.add(n.replace(/\s+(web|app|api|ui|frontend|backend|server|client|cli|core|service|mobile)$/i, "").trim());
  }
  const all = [
    ...sectionsFromDoc(claudeMd, "Overview", dropNames),
    ...sectionsFromDoc(readmeMd, "Overview", dropNames),
  ];
  const seen = new Set<string>();
  const out: DocSection[] = [];
  for (const s of all) {
    const key = s.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= MAX_SECTIONS) break;
  }
  return out;
}
