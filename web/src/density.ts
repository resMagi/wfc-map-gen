import { BEACH, DEEP_WATER, NUM_CLASSES } from "./terrain";

/** Classes whose amount follows from the coastline, not from density. */
export const UNREGULATED = [DEEP_WATER, BEACH];

/**
 * Area share per class among the regulated classes (all but deep water and
 * beach, whose amounts follow from the coastline). Unregulated classes get
 * -1, which the solver ignores.
 */
export function classShares(counts: ArrayLike<number>): number[] {
  let total = 0;
  for (let c = 0; c < NUM_CLASSES; c++) if (!UNREGULATED.includes(c)) total += counts[c] ?? 0;
  return Array.from({ length: NUM_CLASSES }, (_, c) =>
    UNREGULATED.includes(c) ? -1 : total > 0 ? (counts[c] ?? 0) / total : 0,
  );
}

/** Cells per class in a class grid (values >= NUM_CLASSES are ignored). */
export function countClasses(classes: ArrayLike<number>): number[] {
  const counts = new Array<number>(NUM_CLASSES).fill(0);
  for (let i = 0; i < classes.length; i++) if (classes[i] < NUM_CLASSES) counts[classes[i]]++;
  return counts;
}

/**
 * Set one class's share and scale the other regulated classes so the
 * shares still add up to 1. If all others are 0, they share the rest evenly.
 */
export function withShare(shares: number[], cls: number, value: number): number[] {
  const v = Math.min(1, Math.max(0, value));
  const others = shares.reduce((sum, s, c) => (c === cls || UNREGULATED.includes(c) ? sum : sum + s), 0);
  const regulated = shares.filter((_, c) => c !== cls && !UNREGULATED.includes(c)).length;
  return shares.map((s, c) => {
    if (UNREGULATED.includes(c)) return -1;
    if (c === cls) return v;
    return others > 0 ? (s / others) * (1 - v) : (1 - v) / regulated;
  });
}
