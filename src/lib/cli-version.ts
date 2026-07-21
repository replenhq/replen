const FALLBACK = "1.6.2";
const TTL_MS = 6 * 60 * 60 * 1000;

let cached = FALLBACK;
let fetchedAt = 0;
let inFlight = false;

export function getLatestCliVersion(): string {
  const now = Date.now();
  if (!inFlight && now - fetchedAt > TTL_MS) {
    inFlight = true;
    fetchedAt = now;
    fetch("https://registry.npmjs.org/replen/latest", { signal: AbortSignal.timeout(2500) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: unknown) => {
        const v = (j as { version?: unknown } | null)?.version;
        if (typeof v === "string" && /^\d+\.\d+\.\d+/.test(v)) cached = v;
      })
      .catch(() => { })
      .finally(() => { inFlight = false; });
  }
  return cached;
}
