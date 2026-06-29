export type ImmersionTier = "off" | "embeddings" | "full-code";

const VALID: ReadonlySet<string> = new Set(["off", "embeddings", "full-code"]);

export function isSelfHost(): boolean {
  const v = (process.env.REPLEN_SELF_HOST ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function coerce(t: string | null | undefined): ImmersionTier | null {
  return t && VALID.has(t) ? (t as ImmersionTier) : null;
}

export function resolveImmersionTier(opts: { accountTier?: string | null; repoTier?: string | null }): ImmersionTier {
  const repo = coerce(opts.repoTier);
  if (repo) return repo;
  if (isSelfHost()) return "embeddings";
  return coerce(opts.accountTier) ?? "off";
}
