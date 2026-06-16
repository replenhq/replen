export type DocSection = { label: string; text: string };

const MAX_SECTIONS = Math.max(1, parseInt(process.env.REPLEN_DOC_MAX_SECTIONS ?? "8", 10) || 8);
const MIN_BODY_CHARS = 40;
const MAX_SECTION_CHARS = 7000;

const BOILERPLATE = /^(install\b|installation|usage|how to use|getting started|quick ?start|setup|set up|prerequisites?|requirements?|licen[sc]e|contributing|contribution|table of contents|contents|development|developing|testing|tests?|deployment|deploy(ing)?|building|build\b|ci\/cd|^ci$|faq|frequently asked|change ?log|roadmap|acknowledge?ments?|credits|authors?|maintainers?|contact|support|getting help|sponsors?|donate|funding|stars?|badges?|disclaimer|warranty|security policy|code of conduct|repo layout|repository layout|project structure|directory structure|file structure|folder structure|layout|status|replen tags|tags|overview|introduction|intro\b|about\b|summary|features?|configuration|config\b|commands?|environments?|env\b|stack\b|tech stack|active areas?|niche|domain|constraints?|non.?goals?|anti.?patterns?|integration preferences?|what it is|how it works|architecture|notes?|todo|option \d|step \d)/i;

const NEGATIVE = /(not in scope|out of scope|non.?goals?|what'?s not|anti.?patterns?|don'?t|do not|avoid|won'?t|limitations?|known issues?|caveats?|gotchas?|deprecated|exclusions?)/i;

const META_TOOLING = /(claude code|claude\b|\bmcp\b|model context protocol|cursor|copilot|\bagents?\b|subagents?|\bhooks?\b|slash commands?|\breplen\b|ai assistant|coding assistant|gemini|codex|\bllm instructions?\b)/i;

const NARRATION_NOISE = /(teleprompter|narration|voice-?over|screencast|b-?roll|storyboard|walkthrough script|demo script)/i;
const STRUCTURAL_HEADING = /^((project |system |architecture |code |repo |high.?level )?overview|why|why this( matters| project| works)?|what|what['’]s this|what is this|what this( project)?( is| does| means)?|what it( is| does)|what we (do|built)|how( it| this)? works|data flow|control flow|data model|sibling (tooling|projects?|repos?)|related (tooling|projects?|work)|motivation|background|context|rationale|goals?|objectives?|purpose|next steps?|what['’]s next|the (problem|solution)|problem statement|tl;?dr)$/i;
export function isNoiseFacetLabel(label: string): boolean {
  const l = label.trim();
  if (!l) return true;
  if (/\b\d{1,2}:\d{2}\b/.test(l)) return true;
  if (/^\d{1,3}\s*[-.)]/.test(l)) return true;
  if ((l.match(/[a-z]/gi) ?? []).length < 3) return true;
  if (NARRATION_NOISE.test(l)) return true;
  if (STRUCTURAL_HEADING.test(l)) return true;
  if (/^q[1-4]\b/i.test(l)) return true;
  if (/\b[A-Za-z]{2,5}\d+\.[a-z]/.test(l)) return true;
  if ((l.match(/\b[A-Z][a-z]+[A-Z][a-z]+\b/g) ?? []).length >= 2) return true;
  if (/\(\d+[^)]*\)\s*$/.test(l)) return true;
  if (/\b(pages?|posts?|articles?)\s+(to|at|already)\b/i.test(l)) return true;
  if (/\b(to delete|to create|to remove|already present|wrong url|needs? (relocation|review|update))\b/i.test(l)) return true;
  return false;
}

const INFRA_CORE =
  "(aws s3|amazon s3|s3|object storage|blob storage|file uploads?|file storage|" +
  "docker( compose)?|dockerfile|containeri[sz]ation|kubernetes|k8s|helm|" +
  "ci ?/? ?cd|continuous (integration|delivery|deployment)|github actions|gitlab ci|" +
  "terraform|infrastructure as code|deployment|devops|cloud infrastructure|" +
  "job ?queues?|task ?queues?|message ?queues?|worker ?queues?|queues?|bullmq|celery|sidekiq|" +
  "nginx|reverse proxy|load balancing|environment variables?|configuration|secrets management)";
const GENERIC_INFRA_RE = new RegExp(
  `^${INFRA_CORE}( (integration|support|setup|config(uration)?|storage|hosting|pipeline|workflows?|deployment|management|automation))?$`,
  "i",
);
export function isGenericInfraFacetLabel(label: string): boolean {
  const l = label.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return GENERIC_INFRA_RE.test(l);
}

const GENERIC_CAP_CORE =
  "(core|core components?|components?|modules?|utilit(y|ies)|helpers?|" +
  "optim(i[sz]ation|i[sz]er)|performance|scalability|reliability|" +
  "database|databases|data ?store|persistence|postgres(ql)?|mysql|sqlite|mongodb|" +
  "caching|cache|logging|monitoring|observability|telemetry|metrics|" +
  "api|apis|rest api|backend|frontend|full ?stack|web app|application|library|framework|" +
  "html|html5|css|css3|markup|stylesheet|web ?page|static site|" +
  "scanner|scanning|scanner testing|testing|automation|tooling|integration|general)";
const GENERIC_CAP_RE = new RegExp(
  `^${GENERIC_CAP_CORE}( (support|integration|layer|module|system|engine|service|pipeline|management))?$`,
  "i",
);
export function isGenericProbeFacetLabel(label: string): boolean {
  const l = label.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return GENERIC_INFRA_RE.test(l) || GENERIC_CAP_RE.test(l);
}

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
    if (isNoiseFacetLabel(label)) continue;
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

export function extractDocSections(readmeMd: string | null, claudeMd: string | null, projectName?: string | null, projectSlug?: string | null): DocSection[] {
  const dropNames = new Set<string>();
  for (const raw of [projectName, projectSlug]) {
    if (!raw) continue;
    const n = norm(raw);
    if (!n) continue;
    dropNames.add(n);
    dropNames.add(n.replace(/\s+(web|app|api|ui|frontend|backend|server|client|cli|core|service|mobile|cv|edge|infra|engine)$/i, "").trim());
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
