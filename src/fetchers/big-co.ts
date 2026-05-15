export const BIG_CO_OWNERS = new Set<string>([
  "anthropic", "openai", "google", "google-ai-edge", "google-deepmind", "deepmind",
  "meta-llama", "facebookresearch", "facebook", "huggingface",
  "microsoft", "azure", "aws", "amazon", "amazonwebservices", "googlecloudplatform",
  "vercel", "supabase", "neondatabase", "planetscale", "cloudflare",
  "stripe", "shopify", "linear", "notion-os", "github",
  "torvalds", "kubernetes", "kubernetes-sigs", "etcd-io",
  "nestjs", "nodejs", "denoland", "bunjs", "rust-lang",
  "vuejs", "facebook", "vercel-labs", "shadcn-ui",
]);

export const STAR_CEILING = parseInt(process.env.OSS_DIGEST_STAR_CEILING ?? "30000", 10);

export function isBigCoOwner(owner: string): boolean {
  return BIG_CO_OWNERS.has(owner.toLowerCase());
}

export function isTooEstablished(stars: number | null | undefined): boolean {
  if (typeof stars !== "number") return false;
  return stars >= STAR_CEILING;
}

export function shouldSkip(owner: string, stars: number | null | undefined): { skip: boolean; reason?: string } {
  if (isBigCoOwner(owner)) return { skip: true, reason: `big-co owner: ${owner}` };
  if (isTooEstablished(stars)) return { skip: true, reason: `too established: ${stars} stars` };
  return { skip: false };
}
