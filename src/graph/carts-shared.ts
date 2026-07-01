export type CartLayout = "table" | "board" | "cards" | "map" | "timeline";

export type CartColumnType =
  | "title"
  | "text"
  | "num"
  | "bar"
  | "modality"
  | "provenance"
  | "date";

export type CartColumn = { key: string; label: string; type: CartColumnType; align?: "right" };

export type CartCardMeta = { icon: "star" | "hex" | "doc" | "split" | "folder"; text: string };
export type CartCard = {
  key: string;
  title: string;
  node: string;
  repo: string;
  projectSlug: string | null;
  column: string;
  meta: CartCardMeta[];
  match: number | null;
  sub: string | null;
};
export type CartCardDetail = CartCard;
export type CartGroup = { key: string; label: string; total: number; cards: CartCard[] };

export type CartMapPoint = {
  node: string;
  label: string;
  kind: string;
  theme: string | null;
  provenance: string | null;
  modality: string | null;
  verdict: string | null;
};

export type CartTimelineItem = {
  node: string;
  title: string;
  at: number | null;
  tag: string | null;
  sub: string | null;
};

export type CartResult = {
  id: string;
  name: string;
  description: string;
  icon: string;
  layout: CartLayout;
  count: number;
  columns: CartColumn[];
  rows: Record<string, string | number | boolean | string[] | null>[];
  barMax: number;
  groups?: CartGroup[];
  points?: CartMapPoint[];
  timeline?: CartTimelineItem[];
  summary?: { text: string; accent?: boolean }[];
};

export type CartFilters = {
  provenance?: string;
  modality?: string;
  verdict?: string;
  project?: string;
  q?: string;
};

export type CartMeta = { id: string; name: string; description: string; icon: string; layout: CartLayout };

export type SavedCart = { id: number; name: string; baseCart: string; layout: CartLayout | null; filters: CartFilters };

export const VERDICT_COLUMNS = ["adopt", "port", "cherry-pick", "clean-room", "upgrade", "skip"];

export const CARTS: CartMeta[] = [
  { id: "blind-spots", name: "Blind spots", icon: "gap", layout: "table",
    description: "capabilities you have with no tool, library or candidate filling them" },
  { id: "triage", name: "Triage board", icon: "board", layout: "board",
    description: "candidates and suggestions, grouped by verdict" },
  { id: "keystones", name: "Keystones", icon: "cards", layout: "table",
    description: "the capabilities that recur across the most repos" },
  { id: "brought-in", name: "Brought in", icon: "table", layout: "table",
    description: "candidates you adopted, ported, or cherry-picked" },
  { id: "stale", name: "Stale deferrals", icon: "table", layout: "table",
    description: "verdicts to port or cherry-pick that you haven't acted on, oldest first" },
  { id: "by-domain", name: "By domain", icon: "map", layout: "table",
    description: "capabilities grouped by the domain they belong to" },
];

export function fmtStars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

export function fmtAgo(epochOrIso: string | number | null): string {
  if (epochOrIso == null) return "";
  let then: number;
  if (typeof epochOrIso === "number") then = epochOrIso * 1000;
  else { const t = Date.parse(epochOrIso); if (Number.isNaN(t)) return String(epochOrIso); then = t; }
  const days = Math.floor((Date.now() - then) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "1d ago";
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
