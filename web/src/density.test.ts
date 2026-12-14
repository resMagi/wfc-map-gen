import { describe, expect, it } from "vitest";
import { classShares, countClasses, withShare } from "./density";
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

describe("withShare", () => {
  it("sets one share and scales the others so they still add up to 1", () => {
    // -1 marks the unregulated classes (open sea, beach)
    const shares = [-1, 0.1, -1, 0.6, 0.2, 0.0, 0.1];
    const out = withShare(shares, 6, 0.3);
    expect(out[6]).toBeCloseTo(0.3);
    expect(out[0]).toBe(-1);
    expect(out[2]).toBe(-1);
    const sum = out.reduce((s, v) => (v >= 0 ? s + v : s), 0);
    expect(sum).toBeCloseTo(1);
    // others keep their proportions
    expect(out[3] / out[4]).toBeCloseTo(3);
  });
});
