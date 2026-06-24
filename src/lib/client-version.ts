const REGISTRY_URL = "https://registry.npmjs.org/@replen/mcp/latest";
const TTL_MS = 6 * 60 * 60 * 1000;

let cache: { version: string | null; at: number } | null = null;

export async function latestMcpVersion(now = Date.now()): Promise<string | null> {
  if (cache && now - cache.at < TTL_MS) return cache.version;
  try {
    const res = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(`registry ${res.status}`);
    const json = (await res.json()) as { version?: string };
    cache = { version: typeof json.version === "string" ? json.version : null, at: now };
  } catch {
    cache = { version: cache?.version ?? null, at: now };
  }
  return cache.version;
}

export function semverLt(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x < y) return true;
    if (x > y) return false;
  }
  return false;
}

export async function clientUpgradeNudge(clientHeader: string | null): Promise<string> {
  const latest = await latestMcpVersion();
  if (!latest) return "";
  const cur = clientHeader?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null;
  if (!cur) return "";
  const cv = cur.split(".").map((n) => parseInt(n, 10) || 0);
  const lv = latest.split(".").map((n) => parseInt(n, 10) || 0);
  if (cv[0] > lv[0] || (cv[0] === lv[0] && (cv[1] ?? 0) >= (lv[1] ?? 0))) return "";
  return "_Heads up, a newer Replen is available (this is how you get new features like Leaps and Recall). Run `npx -y @replen/mcp@latest` and restart your session to update — it clears the stale npx cache._";
}

export function withUpgradeNudge(displayText: string | null, nudge: string): string | null {
  if (!nudge) return displayText;
  return displayText ? `${displayText}\n\n${nudge}` : nudge;
}
