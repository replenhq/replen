export function domainPriorPenalty(centroidCos: number | null, weight: number, floor: number): number {
  if (weight <= 0 || centroidCos === null || !Number.isFinite(centroidCos)) return 0;
  const deficit = Math.max(0, floor - centroidCos);
  return weight * deficit;
}
