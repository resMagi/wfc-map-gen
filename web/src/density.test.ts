import { describe, expect, it } from "vitest";
import { classShares, countClasses } from "./density";
import { BEACH, DEEP_WATER, GRASS, MOUNTAIN } from "./terrain";

describe("density", () => {
  it("counts classes and ignores open cells", () => {
    const counts = countClasses(new Uint8Array([0, 0, 3, 3, 6, 255, 131]));
    expect(counts).toEqual([2, 0, 0, 2, 0, 0, 1]);
  });

  it("leaves deep water and beach unregulated and normalises the rest", () => {
    const shares = classShares([50, 0, 20, 30, 0, 0, 10]);
    expect(shares[DEEP_WATER]).toBe(-1);
    expect(shares[BEACH]).toBe(-1);
    expect(shares[GRASS]).toBeCloseTo(0.75);
    expect(shares[MOUNTAIN]).toBeCloseTo(0.25);
  });
});
