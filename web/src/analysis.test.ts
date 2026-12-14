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
import { DEEP_WATER, GRASS, MOUNTAIN } from "./terrain";

const none = (n: number) => new Uint8Array(n).fill(NO_STROKE);

describe("compose", () => {
  it("excludes lettering and lines and gives them the nearest terrain", () => {
    // 4x1: sea, lettering, lines, grass
    const labels = Uint8Array.from([DEEP_WATER, LETTERING, LINES, GRASS]);
    const { classes, excluded } = compose(4, 1, labels, new Float32Array(4), none(4), 0);
    expect(Array.from(excluded)).toEqual([0, Excluded.Lettering, Excluded.Lettering, 0]);
    expect(Array.from(classes)).toEqual([DEEP_WATER, DEEP_WATER, GRASS, GRASS]);
  });

  it("trusts the text detector less on drawn terrain", () => {
    const labels = Uint8Array.from([GRASS, MOUNTAIN, MOUNTAIN]);
    const text = Float32Array.from([0.1, 0.1, 0.5]);
    const { excluded } = compose(3, 1, labels, text, none(3), 0);
    expect(Array.from(excluded)).toEqual([Excluded.Lettering, Excluded.NoMirror, Excluded.Lettering]);
  });

  it("lets strokes override the analysis", () => {
    const labels = Uint8Array.from([LETTERING, GRASS, GRASS]);
    const strokes = Uint8Array.from([USABLE, LINES, MOUNTAIN]);
    const { classes, excluded } = compose(3, 1, labels, new Float32Array(3), strokes, 0);
    expect(Array.from(excluded)).toEqual([Excluded.NoMirror, Excluded.Lettering, Excluded.NoMirror]);
    expect(classes[2]).toBe(MOUNTAIN);
  });
});

describe("suggestMapping", () => {
  it("maps text-heavy clusters to lettering and others to the heuristic's majority", () => {
    const clusters = Uint8Array.from([0, 0, 1, 1]);
    const text = Float32Array.from([0, 0, 0.2, 0.3]);
    const heuristic = Uint8Array.from([DEEP_WATER, DEEP_WATER, GRASS, GRASS]);
    expect(suggestMapping(clusters, 2, text, heuristic, new Uint8Array(4))).toEqual([DEEP_WATER, LETTERING]);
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
      learned: null,
    };
    expect(trainingSet(a, [GRASS, GRASS], none(2))).toBeNull();
    const set = trainingSet(a, [GRASS, GRASS], Uint8Array.from([NO_STROKE, LINES]))!;
    expect(Array.from(set.labels)).toEqual([GRASS, LINES]);
    expect(set.weights[1]).toBeGreaterThan(set.weights[0]);
  });
});
