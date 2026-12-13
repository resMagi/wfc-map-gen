import { describe, expect, it } from "vitest";
import { buildConstraints, fillOutline, stampCircle } from "./constraints";
import { DEEP_WATER, LAND_MASK, Paint, WATER_MASK } from "./terrain";

const g = { width: 20, height: 12 };

describe("fillOutline", () => {
  it("closes an open freehand ring and fills it", () => {
    const layer = new Uint8Array(g.width * g.height);
    // three sides of a square; the fourth is closed automatically
    const pts = [
      { x: 4, y: 2 },
      { x: 14, y: 2 },
      { x: 14, y: 9 },
      { x: 4, y: 9 },
    ];
    fillOutline(layer, g, pts, Paint.Land);
    expect(layer[8 + 5 * g.width]).toBe(Paint.Land);
    expect(layer[4 + 5 * g.width]).toBe(Paint.Land);
    expect(layer[1 + 5 * g.width]).toBe(Paint.None);
    expect(layer[8 + 10 * g.width]).toBe(Paint.None);
  });
});

describe("buildConstraints", () => {
  it("keeps a free band between land and water", () => {
    const layer = new Uint8Array(g.width * g.height);
    stampCircle(layer, g, 10, 6, 4, Paint.Land);
    const allowed = buildConstraints(layer, g, 1, true);
    expect(allowed[10 + 6 * g.width]).toBe(LAND_MASK);
    expect(allowed[0]).toBe(WATER_MASK);
    // a cell on the coast is unconstrained
    const coast = [...allowed].filter((m) => m === 0).length;
    expect(coast).toBeGreaterThan(0);
  });

  it("leaves unpainted cells free unless they count as water", () => {
    const layer = new Uint8Array(g.width * g.height);
    expect(buildConstraints(layer, g, 1, false).every((m) => m === 0)).toBe(true);
    expect(buildConstraints(layer, g, 1, true).every((m) => m === WATER_MASK)).toBe(true);
  });

  it("merges compatible paints instead of freeing them", () => {
    const layer = new Uint8Array(g.width * g.height).fill(Paint.Land);
    stampCircle(layer, g, 10, 6, 2, Paint.Mountain);
    const allowed = buildConstraints(layer, g, 1, false);
    for (const m of allowed) expect(m & ~LAND_MASK).toBe(0);
  });
});

describe("deep water distance", () => {
  it("forces deep water far from land only", () => {
    const g2 = { width: 40, height: 20 };
    const layer = new Uint8Array(g2.width * g2.height);
    stampCircle(layer, g2, 8, 10, 3, Paint.Land);
    const allowed = buildConstraints(layer, g2, 1, true, 6);
    expect(allowed[39 + 10 * g2.width]).toBe(1 << DEEP_WATER);
    expect(allowed[14 + 10 * g2.width]).toBe(WATER_MASK);
  });
});
