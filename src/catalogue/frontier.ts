export const FRONTIER_MONTHS = Math.max(1, parseInt(process.env.REPLEN_CATALOGUE_FRONTIER_MONTHS ?? "24", 10) || 24);
export const FRONTIER_MAX_BOOST = Math.max(0, parseFloat(process.env.REPLEN_CATALOGUE_FRONTIER_BOOST ?? "0.12"));

export function frontierBoost(ageDays: number | null): number {
  if (ageDays == null || ageDays < 0) return 0;
  const windowDays = FRONTIER_MONTHS * 30;
  if (ageDays >= windowDays) return 0;
  return FRONTIER_MAX_BOOST * (1 - ageDays / windowDays);
}
