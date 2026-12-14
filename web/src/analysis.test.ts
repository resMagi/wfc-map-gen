import { describe, expect, it } from "vitest";
import {
  compose,
  Excluded,
  LETTERING,
  LINES,
  NO_STROKE,
  suggestMapping,
  trainingSet,
  USABLE,
  type Analysis,
} from "./analysis";
import { BEACH, DEEP_WATER, FOREST, GRASS, MOUNTAIN, SHALLOW_WATER } from "./terrain";

const none = (n: number) => new Uint8Array(n).fill(NO_STROKE);

describe("compose", () => {
  it("excludes lettering and lines and gives them the nearest terrain", () => {
    // 4x1: sea, lettering, lines, grass
    const labels = Uint8Array.from([DEEP_WATER, LETTERING, LINES, GRASS]);
    const { classes, excluded } = compose(4, 1, labels, new Float32Array(4), none(4), { textDilate: 0 });
    expect(Array.from(excluded)).toEqual([0, Excluded.Lettering, Excluded.Lettering, 0]);
    expect(Array.from(classes)).toEqual([DEEP_WATER, DEEP_WATER, GRASS, GRASS]);
  });

  it("trusts the text detector less on drawn terrain", () => {
    const labels = Uint8Array.from([GRASS, MOUNTAIN, MOUNTAIN]);
    const text = Float32Array.from([0.1, 0.1, 0.5]);
    const { excluded } = compose(3, 1, labels, text, none(3), { textDilate: 0 });
    expect(Array.from(excluded)).toEqual([Excluded.Lettering, Excluded.NoMirror, Excluded.Lettering]);
  });

  it("lets strokes override the analysis", () => {
    const labels = Uint8Array.from([LETTERING, GRASS, GRASS]);
    const strokes = Uint8Array.from([USABLE, LINES, MOUNTAIN]);
    const { classes, excluded } = compose(3, 1, labels, new Float32Array(3), strokes, { textDilate: 0 });
    expect(Array.from(excluded)).toEqual([Excluded.NoMirror, Excluded.Lettering, Excluded.NoMirror]);
    expect(classes[2]).toBe(MOUNTAIN);
  });
});

describe("compose with unusual cells", () => {
  it("skips the most unusual share of each class but keeps its terrain", () => {
    const n = 100;
    const labels = Uint8Array.from({ length: n }, (_, i) => (i < 50 ? DEEP_WATER : GRASS));
    const unusual = Float32Array.from({ length: n }, (_, i) => (i % 50) / 50);
    const { classes, excluded } = compose(10, 10, labels, new Float32Array(n), none(n), {
      textDilate: 0,
      unusual,
      skipUnusual: 0.1,
    });
    const skipped = (lo: number) => Array.from(excluded.slice(lo, lo + 50)).filter((e) => e === Excluded.Lettering).length;
    expect(skipped(0)).toBe(4);
    expect(skipped(50)).toBe(4);
    expect(classes[49]).toBe(DEEP_WATER);
  });
});

describe("suggestMapping", () => {
  // 6x4 map: a sea on the left (with a lake on land), land on the right with
  // a mountain drawing, a green forest drawing and a label.
  //   S S L L M M
  //   S S L F F L
  //   S S L W L T
  //   S S L L L T
  const rows = ["SSLLMM", "SSLFFL", "SSLWLT", "SSLLLT"];
  const cluster = { S: 0, L: 1, M: 2, F: 3, W: 4, T: 5 } as const;
  const look = {
    S: { rgb: [0.3, 0.5, 0.7], edge: 0.01, ink: [-1, -1, -1] },
    W: { rgb: [0.3, 0.5, 0.7], edge: 0.01, ink: [-1, -1, -1] },
    L: { rgb: [0.9, 0.8, 0.6], edge: 0.02, ink: [0.5, 0.4, 0.3] },
    M: { rgb: [0.8, 0.75, 0.6], edge: 0.1, ink: [0.4, 0.3, 0.2] },
    F: { rgb: [0.8, 0.8, 0.6], edge: 0.1, ink: [0.2, 0.45, 0.15] },
    T: { rgb: [0.8, 0.7, 0.5], edge: 0.08, ink: [0.1, 0.1, 0.1] },
  };
  const cells = rows.join("").split("") as (keyof typeof cluster)[];
  const stats = {
    width: 6,
    height: 4,
    clusters: Uint8Array.from(cells, (c) => cluster[c]),
    clusterCount: 6,
    text: Float32Array.from(cells, (c) => (c === "T" ? 0.3 : 0)),
    color: Float32Array.from(cells.flatMap((c) => look[c].rgb)),
    edge: Float32Array.from(cells, (c) => look[c].edge),
    ink: Float32Array.from(cells.flatMap((c) => look[c].ink)),
  };

  it("labels clusters from colour-independent cues", () => {
    // The colour heuristic got everything wrong: it must not matter.
    const { mapping, reasons } = suggestMapping(stats, new Uint8Array(24).fill(GRASS), new Uint8Array(24));
    expect(mapping).toEqual([DEEP_WATER, GRASS, MOUNTAIN, FOREST, SHALLOW_WATER, LETTERING]);
    expect(reasons[3]).toMatch(/^Forest: drawing/);
  });

  it("splits a drawing cluster that mixes trees and mountains by ink colour", () => {
    // 10x8 land, plain (cluster 0) in the top 5 rows; below, left half
    // mountains and right half trees, all in one cluster 1.
    const w = 10;
    const h = 8;
    const n = w * h;
    const clusters = Uint8Array.from({ length: n }, (_, i) => (i < 5 * w ? 0 : 1));
    const color = Float32Array.from({ length: n * 3 }, (_, j) => [0.9, 0.8, 0.6][j % 3]);
    const edge = Float32Array.from(clusters, (k) => (k ? 0.1 : 0.01));
    const ink = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const trees = i >= 5 * w && i % w >= 5;
      ink.set(trees ? [0.2, 0.45, 0.15] : [0.4, 0.35, 0.3], i * 3);
    }
    const s = suggestMapping(
      { width: w, height: h, clusters, clusterCount: 2, text: new Float32Array(n), color, edge, ink },
      new Uint8Array(n).fill(GRASS),
      new Uint8Array(n),
    );
    expect(s.clusterCount).toBe(3);
    expect(s.mapping).toEqual([GRASS, MOUNTAIN, FOREST]);
    expect(s.clusters[5 * w + 9]).toBe(2);
    expect(s.clusters[5 * w]).toBe(1);
  });

  it("calls clusters that are half water, half land the coastline", () => {
    // Merge sea and plain land into one cluster on the first two columns.
    const clusters = stats.clusters.map((k, i) => (i % 6 === 1 ? 6 : k));
    const color = stats.color.slice();
    for (let y = 0; y < 4; y++) color.set(y % 2 ? [0.9, 0.8, 0.6] : [0.3, 0.5, 0.7], (y * 6 + 1) * 3);
    const { mapping } = suggestMapping({ ...stats, clusters, color, clusterCount: 7 }, new Uint8Array(24), new Uint8Array(24));
    expect(mapping[6]).toBe(BEACH);
  });

  it("falls back to the colour heuristic when water is not bluer", () => {
    const grey = { ...stats, color: Float32Array.from(cells.flatMap(() => [0.5, 0.5, 0.5])) };
    const heuristic = Uint8Array.from(cells, (c) => (c === "S" || c === "W" ? DEEP_WATER : GRASS));
    const { mapping } = suggestMapping(grey, heuristic, new Uint8Array(24));
    expect(mapping[0]).toBe(DEEP_WATER);
    expect(mapping[1]).toBe(GRASS);
  });
});

describe("trainingSet", () => {
  it("weights stroked patches above cluster labels", () => {
    const a: Analysis = {
      width: 2,
      height: 1,
      patchWidth: 2,
      patchHeight: 1,
      clusters: Uint8Array.from([0, 1]),
      clusterCount: 2,
      text: new Float32Array(2),
      color: new Float32Array(6),
      edge: new Float32Array(2),
      ink: new Float32Array(6),
      unusual: new Float32Array(2),
      learned: null,
    };
    expect(trainingSet(a, [GRASS, GRASS], none(2))).toBeNull();
    const set = trainingSet(a, [GRASS, GRASS], Uint8Array.from([NO_STROKE, LINES]))!;
    expect(Array.from(set.labels)).toEqual([GRASS, LINES]);
    expect(set.weights[1]).toBeGreaterThan(set.weights[0]);
  });
});
