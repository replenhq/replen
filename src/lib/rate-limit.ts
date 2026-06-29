const buckets = new Map<string, number[]>();
const MAX_KEYS = 50_000;

export function allowAction(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const cutoff = now - windowMs;
  const recent = (buckets.get(key) ?? []).filter((t) => t > cutoff);
  if (recent.length >= limit) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > MAX_KEYS) {
    for (const [k, ts] of buckets) {
      const live = ts.filter((t) => t > cutoff);
      if (live.length === 0) buckets.delete(k); else buckets.set(k, live);
      if (buckets.size <= MAX_KEYS) break;
    }
  }
  return true;
}

export const WRITE_LIMIT = Math.max(1, parseInt(process.env.REPLEN_WRITE_RATE_LIMIT ?? "600", 10) || 600);
export const WRITE_WINDOW_MS = 60 * 60 * 1000;
