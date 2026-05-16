export function escapeHtml(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/`/g, "&#96;");
}

export function escapeHref(s: string): string {
  const t = String(s ?? "").trim();
  if (t.startsWith("#")) return escapeAttr(t);
  try {
    const u = new URL(t);
    if (u.protocol === "http:" || u.protocol === "https:") return escapeAttr(u.toString());
  } catch {
  }
  return "#";
}
