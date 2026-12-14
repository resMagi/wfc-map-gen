// Turns the AI analysis of a template (feature clusters, text detector) into
// the template's class grid and exclusion flags. Pure functions, see
// analysis.test.ts.
import { BEACH, DEEP_WATER, FOREST, GRASS, HILLS, MOUNTAIN, NUM_CLASSES, SHALLOW_WATER } from "./terrain";

/** Labels beyond the terrain classes: never copied into a generated map. */
export const LETTERING = NUM_CLASSES;
export const LINES = NUM_CLASSES + 1;
export const NUM_LABELS = NUM_CLASSES + 2;
/** Stroke value: the user made the cell usable again. */
export const USABLE = 255;
/** Stroke value: no stroke on this cell. */
export const NO_STROKE = 254;
/** Internal: usable cell whose terrain is taken from its neighbours. */
const UNKNOWN = 253;

/** Template cell flags, see `core/src/classify.rs`. */
export const Excluded = { Usable: 0, Lettering: 1, NoMirror: 2 } as const;

export interface Analysis {
  width: number;
  height: number;
  /** Size of the feature grid (the features stay in the analysis worker). */
  patchWidth: number;
  patchHeight: number;
  /** Cluster per template cell. */
  clusters: Uint8Array;
  clusterCount: number;
  /** Share of each cell the text detector marks as text (0..1). */
  text: Float32Array;
  /** Mean colour per cell (rgb 0..1). */
  color: Float32Array;
  /** Drawing density per cell. */
  edge: Float32Array;
  /** Mean ink colour per cell (rgb 0..1, -1 = no ink). */
  ink: Float32Array;
  /** How unusual each cell looks (feature distance to the nearest common pattern). */
  unusual: Float32Array;
  /** Label per cell predicted from strokes, if trained. */
  learned: Uint8Array | null;
  /** Drawing density of plain land (see Suggestion). */
  plainEdge: number;
}

/** Cells with a drawing of their own: drawing density well above plain land. */
export function drawnCells(a: Pick<Analysis, "edge" | "plainEdge">): Uint8Array {
  const limit = a.plainEdge * DRAWING_FACTOR;
  return Uint8Array.from(a.edge, (e) => (e > limit ? 1 : 0));
}

/** Template cell -> index into the patch grid (nearest patch). */
export function cellToPatch(width: number, height: number, pw: number, ph: number): Uint32Array {
  const out = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const py = Math.min(ph - 1, Math.floor(((y + 0.5) * ph) / height));
    for (let x = 0; x < width; x++) {
      const px = Math.min(pw - 1, Math.floor(((x + 0.5) * pw) / width));
      out[x + y * width] = px + py * pw;
    }
  }
  return out;
}

/** Text share above which a cell counts as text. */
export const TEXT_CELL = 0.04;
/** On drawn terrain (mountains, forest) only clear text counts: hatching looks like letters. */
export const TEXT_CELL_ON_DRAWINGS = 0.25;
/** Share of text cells above which a whole cluster is suggested as lettering. */
const TEXT_CLUSTER = 0.3;

const isDrawing = (label: number) => label === FOREST || label === HILLS || label === MOUNTAIN;

/** Minimum blueness gap between water and land cells. */
const WATER_GAP = 0.15;
/** Water share above which a cluster is water, below one minus it land; between is coast. */
const WATER_CLUSTER = 0.65;
/** A land cluster with this many times the plain land's drawing density is a drawing... */
const DRAWING_FACTOR = 1.6;
/** ...and with this many times, a full drawing (mountains); below it a light one (hills). */
const STRONG_DRAWING = 2.5;
/** Ink greenness above the map's typical ink that marks drawn forest. */
const FOREST_GREEN = 0.06;
/** A drawing cluster with less than this share of green-ink cells (or more than one minus it) is not split. */
const MIXED = 0.15;
/** Smallest split-off cluster, as a share of the map. */
const MIN_SPLIT = 0.002;
/** Water areas smaller than this share of the map (and off the map edge) are lakes. */
const LAKE_SIZE = 0.02;
/** Append the measurements to the reasons. */
const DEBUG = false;

export interface Suggestion {
  /** The clusters, with mixed drawing clusters split by ink colour. */
  clusters: Uint8Array;
  clusterCount: number;
  /** Label per cluster. */
  mapping: number[];
  /** Why, per cluster (shown as a tooltip). */
  reasons: string[];
  /** Drawing density of plain land; a cell needs DRAWING_FACTOR times this to count as drawn. */
  plainEdge: number;
}

type Stats = Pick<Analysis, "width" | "height" | "clusters" | "clusterCount" | "text" | "color" | "edge" | "ink">;

const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * Two-group split of `values` (Otsu): the threshold and the gap between the
 * two groups' means.
 */
export function otsu(values: ArrayLike<number>, lo = -1, hi = 1, bins = 200): { threshold: number; gap: number } {
  const hist = new Float64Array(bins);
  const sums = new Float64Array(bins);
  let total = 0;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor(((v - lo) / (hi - lo)) * bins)));
    hist[b]++;
    sums[b] += v;
    total++;
    sum += v;
  }
  let best = { score: -1, threshold: hi, gap: 0 };
  let w0 = 0;
  let s0 = 0;
  for (let b = 0; b < bins - 1; b++) {
    w0 += hist[b];
    s0 += sums[b];
    const w1 = total - w0;
    if (w0 === 0 || w1 === 0) continue;
    const m0 = s0 / w0;
    const m1 = (sum - s0) / w1;
    const score = w0 * w1 * (m1 - m0) ** 2;
    if (score > best.score) best = { score, threshold: lo + ((b + 1) / bins) * (hi - lo), gap: m1 - m0 };
  }
  return { threshold: best.threshold, gap: best.gap };
}

/**
 * Suggest a label per cluster from cues that hold for maps in most styles:
 * - lettering: the text detector fires on much of the cluster;
 * - water: cells clearly bluer than the rest of the map (two-group split);
 *   clusters that are part water, part land are the coastline;
 * - drawings: much more ink than the plain land; drawings with green ink are
 *   forest, the others mountains (or what the colour rules say, if no ink is green);
 * - lakes and rivers: water in small areas enclosed by land.
 * Falls back to the colour rules where a cue is missing.
 */
export function suggestMapping(a: Stats, heuristic: Uint8Array, heuristicExcluded: Uint8Array): Suggestion {
  const K = a.clusterCount;
  const n = a.width * a.height;
  const size = new Array<number>(K).fill(0);
  const textCells = new Array<number>(K).fill(0);
  const edge = new Array<number>(K).fill(0);
  const votes = Array.from({ length: K }, () => new Array<number>(NUM_LABELS).fill(0));
  for (let i = 0; i < n; i++) {
    const k = a.clusters[i];
    size[k]++;
    if (a.text[i] > TEXT_CELL) textCells[k]++;
    edge[k] += a.edge[i];
    votes[k][heuristicExcluded[i] === Excluded.Lettering ? LETTERING : heuristic[i]]++;
  }
  for (let k = 0; k < K; k++) if (size[k]) edge[k] /= size[k];
  const majority = (k: number, among: number[]) => among.reduce((best, c) => (votes[k][c] > votes[k][best] ? c : best));

  const mapping = new Array<number>(K).fill(GRASS);
  const reasons = new Array<string>(K).fill("");
  const ids = [...Array(K).keys()].filter((k) => size[k] > 0);

  // 1. Lettering.
  const lettering = new Set<number>();
  for (const k of ids) {
    const share = textCells[k] / size[k];
    if (share > TEXT_CLUSTER) {
      lettering.add(k);
      mapping[k] = LETTERING;
      reasons[k] = `text detected on ${pct(share)} of it`;
    }
  }
  const rest = ids.filter((k) => !lettering.has(k));

  // 2. Water vs land, per cell: two-group split by blueness.
  const blue = new Float32Array(n);
  for (let i = 0; i < n; i++) blue[i] = lettering.has(a.clusters[i]) ? NaN : a.color[i * 3 + 2] - a.color[i * 3];
  const split = otsu(blue);
  const byColour = split.gap >= WATER_GAP;
  const waterCell = new Uint8Array(n);
  const waterShare = new Array<number>(K).fill(0);
  if (byColour) {
    for (let i = 0; i < n; i++) if (blue[i] > split.threshold) waterCell[i] = 1;
  } else {
    for (let i = 0; i < n; i++) if (isWater(heuristic[i])) waterCell[i] = 1;
  }
  for (let i = 0; i < n; i++) waterShare[a.clusters[i]] += waterCell[i];
  for (const k of ids) waterShare[k] /= size[k];
  const how = byColour ? "bluer than the land" : "water by the colour rules";
  const water = rest.filter((k) => waterShare[k] >= WATER_CLUSTER);
  const coast = rest.filter((k) => waterShare[k] > 1 - WATER_CLUSTER && waterShare[k] < WATER_CLUSTER);
  const land = rest.filter((k) => waterShare[k] <= 1 - WATER_CLUSTER);
  for (const k of coast) {
    mapping[k] = BEACH;
    reasons[k] = `coastline: ${pct(waterShare[k])} water, the rest land`;
  }

  // 3. Land: plain vs drawings, by drawing density relative to the plain land.
  const byEdge = land.slice().sort((x, y) => edge[x] - edge[y]);
  const half = land.reduce((t, k) => t + size[k], 0) / 2;
  let acc = 0;
  let plainEdge = 0;
  for (const k of byEdge) {
    acc += size[k];
    plainEdge = edge[k];
    if (acc >= half) break;
  }
  const drawings = land.filter((k) => edge[k] > plainEdge * DRAWING_FACTOR);
  const plain = land.filter((k) => !drawings.includes(k));
  for (const k of plain) {
    mapping[k] = GRASS;
    reasons[k] = "plain land";
  }

  // Green ink marks forest. A drawing cluster can mix trees and mountains
  // (both are "drawings" to the image model): its green-ink cells become a
  // cluster of their own.
  const green = smoothInkGreen(a);
  const finite = Array.from(green).filter(Number.isFinite).sort((x, y) => x - y);
  const inkBase = finite.length ? finite[Math.floor(finite.length / 2)] : 0;
  const isGreen = (i: number) => green[i] > inkBase + FOREST_GREEN;
  const clusters = a.clusters.slice();
  const greenCells = new Array<number>(K).fill(0);
  const inkCells = new Array<number>(K).fill(0);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(green[i])) continue;
    inkCells[clusters[i]]++;
    if (isGreen(i)) greenCells[clusters[i]]++;
  }
  const forest: number[] = [];
  const other: number[] = [];
  let count = K;
  for (const k of drawings) {
    const share = greenCells[k] / Math.max(1, inkCells[k]);
    if (share >= 1 - MIXED) forest.push(k);
    else if (share <= MIXED || greenCells[k] < MIN_SPLIT * n) other.push(k);
    else {
      const id = count++;
      for (let i = 0; i < n; i++) if (clusters[i] === k && isGreen(i)) clusters[i] = id;
      size.push(greenCells[k]);
      size[k] -= greenCells[k];
      edge.push(edge[k]);
      votes.push(votes[k].slice());
      forest.push(id);
      other.push(k);
    }
  }
  for (const k of forest) {
    mapping[k] = FOREST;
    reasons[k] = "drawing in green ink";
  }
  for (const k of other) {
    if (forest.length > 0) {
      const light = edge[k] < plainEdge * STRONG_DRAWING;
      mapping[k] = light ? HILLS : MOUNTAIN;
      reasons[k] = `${light ? "light drawing" : "drawing"}, ink not green`;
    } else {
      // All ink has one colour: ask the colour rules what kind of drawing it is.
      mapping[k] = majority(k, [MOUNTAIN, HILLS, FOREST]);
      if (votes[k][mapping[k]] < size[k] * 0.2) mapping[k] = MOUNTAIN;
      reasons[k] = "drawing; kind by the colour rules";
    }
  }
  for (let k = K; k < count; k++) {
    ids.push(k);
    waterShare.push(0);
  }

  // 4. Water: open sea vs lakes and rivers.
  const lake = smallEnclosed(waterCell, a.width, a.height, Math.max(4, LAKE_SIZE * n));
  const lakeCells = new Array<number>(count).fill(0);
  const waterCells = new Array<number>(count).fill(0);
  for (let i = 0; i < n; i++) {
    lakeCells[clusters[i]] += lake[i];
    waterCells[clusters[i]] += waterCell[i];
  }
  for (const k of water) {
    const inLakes = lakeCells[k] / Math.max(1, waterCells[k]) > 0.5;
    mapping[k] = inLakes ? SHALLOW_WATER : DEEP_WATER;
    reasons[k] = how + (inLakes ? ", in small areas enclosed by land" : "");
  }

  for (const k of ids) {
    reasons[k] = `${LABEL_NAMES[mapping[k]]}: ${reasons[k]}`;
    if (DEBUG)
      reasons[k] +=
        ` [water ${pct(waterShare[k])} gap ${split.gap.toFixed(2)} edge ${edge[k].toFixed(3)}/${plainEdge.toFixed(3)}` +
        ` green ${greenCells[k] ?? "-"}/${inkCells[k] ?? "-"} base ${inkBase.toFixed(3)}]`;
  }
  return { mapping, reasons, clusters, clusterCount: count, plainEdge };
}

/** Ink greenness per cell, averaged over the 3x3 cells of the same cluster that have ink; NaN = no ink. */
export function smoothInkGreen(a: Pick<Analysis, "width" | "height" | "clusters" | "ink">): Float32Array {
  const { width, height } = a;
  const raw = new Float32Array(width * height);
  for (let i = 0; i < raw.length; i++) {
    const [r, g, b] = [a.ink[i * 3], a.ink[i * 3 + 1], a.ink[i * 3 + 2]];
    raw[i] = r < 0 ? NaN : g - (r + b) / 2;
  }
  const out = new Float32Array(raw.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = x + y * width;
      if (!Number.isFinite(raw[i])) {
        out[i] = NaN;
        continue;
      }
      let sum = 0;
      let m = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
          const j = xx + yy * width;
          if (a.clusters[j] !== a.clusters[i] || !Number.isFinite(raw[j])) continue;
          sum += raw[j];
          m++;
        }
      }
      out[i] = sum / m;
    }
  }
  return out;
}

const isWater = (c: number) => c === DEEP_WATER || c === SHALLOW_WATER;

/** Cells of 4-connected components smaller than `maxSize` that don't touch the map edge. */
export function smallEnclosed(mask: Uint8Array, width: number, height: number, maxSize: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  const seen = new Uint8Array(mask.length);
  const stack: number[] = [];
  const comp: number[] = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    comp.length = 0;
    let edge = false;
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      comp.push(i);
      const x = i % width;
      const y = (i - x) / width;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) edge = true;
      const visit = (j: number) => {
        if (mask[j] && !seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      };
      if (x > 0) visit(i - 1);
      if (x < width - 1) visit(i + 1);
      if (y > 0) visit(i - width);
      if (y < height - 1) visit(i + width);
    }
    if (!edge && comp.length < maxSize) for (const i of comp) out[i] = 1;
  }
  return out;
}

/** Per-cell label from the cluster mapping, or the learned prediction. */
export function cellLabels(a: Analysis, mapping: number[]): Uint8Array {
  if (a.learned) return a.learned.slice();
  return Uint8Array.from(a.clusters, (k) => mapping[k] ?? GRASS);
}

/**
 * Build the template's class grid and exclusion flags from per-cell labels,
 * the text detector and the user's strokes.
 *
 * Lettering and lines are excluded from copying; their terrain class is taken
 * from the nearest usable cell, so the layout rules still see a coherent map.
 */
export function compose(
  width: number,
  height: number,
  labels: Uint8Array,
  text: Float32Array,
  strokes: Uint8Array,
  options: ComposeOptions = {},
): { classes: Uint8Array; excluded: Uint8Array } {
  const { textDilate = 1, unusual, skipUnusual = 0, smoothAreas: areaRadius = 0, drawn, color } = options;
  const n = width * height;
  const label = labels.slice();
  // Text detector on top of the clusters.
  const textHit = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = text[i];
    if (t > TEXT_CELL_ON_DRAWINGS || (t > TEXT_CELL && !isDrawing(label[i]))) textHit[i] = 1;
  }
  for (let i = 0; i < n; i++) if (textHit[i]) label[i] = LETTERING;
  // Letters often reach a little beyond the detected box.
  if (textDilate > 0) {
    const grown = dilate(textHit, width, height, textDilate);
    for (let i = 0; i < n; i++) if (grown[i] && !isDrawing(label[i]) && label[i] !== LINES) label[i] = LETTERING;
  }
  // Strokes win over everything.
  const forced = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const s = strokes[i];
    if (s === NO_STROKE) continue;
    if (s === USABLE) {
      if (label[i] >= NUM_CLASSES) label[i] = labels[i] < NUM_CLASSES ? labels[i] : UNKNOWN;
      forced[i] = 1;
    } else label[i] = s;
  }

  const excluded = new Uint8Array(n);
  const classes = new Uint8Array(n);
  const queue: number[] = [];
  const known = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const l = label[i];
    if (l < NUM_CLASSES) {
      classes[i] = l;
      known[i] = 1;
      queue.push(i);
      excluded[i] = isDrawing(l) || forced[i] ? Excluded.NoMirror : Excluded.Usable;
    } else {
      // Lettering, lines, or a usable cell whose terrain is unknown.
      excluded[i] = l === UNKNOWN ? Excluded.NoMirror : Excluded.Lettering;
    }
  }
  // Fill unknown terrain from the nearest known cell (multi-source BFS).
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q];
    const x = i % width;
    const y = (i - x) / width;
    const visit = (j: number) => {
      if (known[j]) return;
      known[j] = 1;
      classes[j] = classes[i];
      queue.push(j);
    };
    if (x > 0) visit(i - 1);
    if (x < width - 1) visit(i + 1);
    if (y > 0) visit(i - width);
    if (y < height - 1) visit(i + width);
  }
  if (queue.length === 0) classes.fill(GRASS);
  if (areaRadius > 0) smoothAreas(classes, excluded, width, height, areaRadius, forced, drawn, color);

  // The most unusual cells of every class are not copied either: stray
  // letters, symbols, line crossings, misclassified bits. Their class stays.
  if (unusual && skipUnusual > 0) {
    for (let c = 0; c < NUM_CLASSES; c++) {
      const values: number[] = [];
      for (let i = 0; i < n; i++) if (classes[i] === c && excluded[i] !== Excluded.Lettering && !forced[i]) values.push(unusual[i]);
      if (values.length < 20) continue;
      values.sort((x, y) => x - y);
      const limit = values[Math.floor(values.length * (1 - skipUnusual))];
      for (let i = 0; i < n; i++) {
        if (classes[i] === c && excluded[i] !== Excluded.Lettering && !forced[i] && unusual[i] > limit) {
          excluded[i] = Excluded.Lettering;
        }
      }
    }
  }
  return { classes, excluded };
}

export interface ComposeOptions {
  /** Grow detected text by this many cells. */
  textDilate?: number;
  /** How unusual each cell looks. */
  unusual?: Float32Array;
  /** Share of the most unusual cells per class that is not copied (0..1). */
  skipUnusual?: number;
  /** Find forests, hills and mountain ranges as areas, with this radius in cells (0 = off). */
  smoothAreas?: number;
  /** Cells with a drawing of their own (see drawnCells); used by smoothAreas. */
  drawn?: Uint8Array;
  /** Mean colour per cell; lets areas grow over their shading. */
  color?: Float32Array;
}

/** Terrain drawn as symbols on paper. */
const AREA_CLASSES = [MOUNTAIN, HILLS, FOREST];
/** Share of drawn cells around a cell from which it lies inside an area. */
const AREA_DENSITY = 0.25;
/** A cell differs from plain land if its colour is further from it than this quantile of plain land itself. */
const CHANGE_QUANTILE = 0.9;

/**
 * Find forests, hills and mountain ranges as areas. A forest is drawn as
 * trees with paper, rivers and a name between them; classified cell by cell
 * it falls apart into specks, and the generator copies it as such.
 *
 * 1. Density: per class, the share of cells with a drawing of their own
 *    (`drawn`) within radius `r`. Where it reaches AREA_DENSITY, the cell is
 *    inside an area; where two classes qualify, the denser one wins. Thin
 *    lines (rivers, roads, borders) and stray symbols stay below it.
 * 2. Small enclosed holes (up to (2r+1)² cells) are filled, lettering
 *    included. Bigger enclosed plains stay plain; water is never claimed.
 * 3. Change detection: the area grows outwards, up to 2r cells, over land
 *    whose colour still differs from plain land (`color`), so the shading
 *    around a forest belongs to it and its edge is soft.
 *
 * Inside areas every land cell gets the area's class; lettering and lines
 * keep being excluded from copying. Drawn cells outside any area become
 * plain land that is never copied (their pixels still show the drawing).
 * Cells the user painted (`keep`) stay as they are. Edits in place.
 */
export function smoothAreas(
  classes: Uint8Array,
  excluded: Uint8Array,
  width: number,
  height: number,
  r: number,
  keep: Uint8Array,
  drawn?: Uint8Array,
  color?: Float32Array,
): void {
  const n = width * height;
  const land = (i: number) => !isWater(classes[i]) && classes[i] !== BEACH;
  const wasArea = Uint8Array.from(classes, (c) => (AREA_CLASSES.includes(c) ? 1 : 0));
  const inked = (i: number) => wasArea[i] === 1 && (!drawn || drawn[i] === 1);

  // 1. Density per class; the densest qualifying class owns the cell.
  const owner = new Int8Array(n).fill(-1);
  const best = new Float32Array(n);
  for (const c of AREA_CLASSES) {
    const density = boxMean(Uint8Array.from({ length: n }, (_, i) => (classes[i] === c && inked(i) ? 1 : 0)), width, height, r);
    for (let i = 0; i < n; i++) {
      if (density[i] >= AREA_DENSITY && density[i] > best[i] && land(i)) {
        best[i] = density[i];
        owner[i] = c;
      }
    }
  }

  // 2. Fill small enclosed holes with the class around them.
  const maxHole = (2 * r + 1) ** 2;
  const seen = new Uint8Array(n);
  for (let s = 0; s < n; s++) {
    if (seen[s] || owner[s] >= 0) continue;
    const comp: number[] = [];
    let touchesEdge = false;
    const around = new Map<number, number>();
    const stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      comp.push(i);
      const x = i % width;
      const y = (i - x) / width;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesEdge = true;
      const visit = (j: number) => {
        if (owner[j] >= 0) around.set(owner[j], (around.get(owner[j]) ?? 0) + 1);
        else if (!seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      };
      if (x > 0) visit(i - 1);
      if (x < width - 1) visit(i + 1);
      if (y > 0) visit(i - width);
      if (y < height - 1) visit(i + width);
    }
    if (touchesEdge || comp.length > maxHole || around.size === 0) continue;
    let fill = -1;
    for (const [c, count] of around) if (fill < 0 || count > (around.get(fill) ?? 0)) fill = c;
    for (const i of comp) if (land(i)) owner[i] = fill;
  }

  // 3. Grow over the shading around the areas.
  if (color) {
    const plain: number[] = [];
    for (let i = 0; i < n; i++) if (classes[i] === GRASS && excluded[i] === Excluded.Usable && !(drawn && drawn[i])) plain.push(i);
    if (plain.length > 20) {
      const ref = [0, 1, 2].map((ch) => median(plain.map((i) => color[i * 3 + ch])));
      const dist = (i: number) => Math.hypot(color[i * 3] - ref[0], color[i * 3 + 1] - ref[1], color[i * 3 + 2] - ref[2]);
      const plainDist = plain.map(dist).sort((a, b) => a - b);
      const limit = plainDist[Math.floor(plainDist.length * CHANGE_QUANTILE)];
      let frontier: number[] = [];
      for (let i = 0; i < n; i++) if (owner[i] >= 0) frontier.push(i);
      for (let step = 0; step < 2 * r && frontier.length; step++) {
        const next: number[] = [];
        for (const i of frontier) {
          const x = i % width;
          const y = (i - x) / width;
          const grow = (j: number) => {
            if (owner[j] < 0 && land(j) && dist(j) > limit) {
              owner[j] = owner[i];
              next.push(j);
            }
          };
          if (x > 0) grow(i - 1);
          if (x < width - 1) grow(i + 1);
          if (y > 0) grow(i - width);
          if (y < height - 1) grow(i + width);
        }
        frontier = next;
      }
    }
  }

  // Apply.
  for (let i = 0; i < n; i++) {
    if (keep[i]) continue;
    const c = owner[i];
    if (c >= 0) {
      classes[i] = c;
      if (excluded[i] === Excluded.Usable) excluded[i] = Excluded.NoMirror;
    } else if (wasArea[i]) {
      classes[i] = GRASS;
      if (inked(i)) excluded[i] = Excluded.Lettering;
    }
  }
}

/** Mean of a 0/1 mask over the (2r+1)² square around every cell, clipped at the edges. */
function boxMean(mask: Uint8Array, width: number, height: number, r: number): Float32Array {
  const sat = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += mask[x + y * width];
      sat[x + 1 + (y + 1) * (width + 1)] = sat[x + 1 + y * (width + 1)] + row;
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height, y + r + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width, x + r + 1);
      const sum = sat[x1 + y1 * (width + 1)] - sat[x0 + y1 * (width + 1)] - sat[x1 + y0 * (width + 1)] + sat[x0 + y0 * (width + 1)];
      out[x + y * width] = sum / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

function median(values: number[]): number {
  const v = values.slice().sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

/** Square dilation of a 0/1 mask. */
export function dilate(mask: Uint8Array, width: number, height: number, r: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[x + y * width]) continue;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < width) out[xx + yy * width] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * Training rows for the stroke classifier, at patch level: every patch gets
 * its cluster's label with weight 1; patches under strokes get the stroke's
 * label with a high weight.
 */
export function trainingSet(
  a: Analysis,
  mapping: number[],
  strokes: Uint8Array,
  strokeWeight = 8,
): { labels: Int32Array; weights: Float32Array } | null {
  const np = a.patchWidth * a.patchHeight;
  const toPatch = cellToPatch(a.width, a.height, a.patchWidth, a.patchHeight);
  // Majority cluster label per patch.
  const labels = new Int32Array(np).fill(-1);
  const weights = new Float32Array(np);
  const strokeVotes = new Map<number, number[]>();
  for (let i = 0; i < toPatch.length; i++) {
    const p = toPatch[i];
    if (labels[p] < 0) {
      labels[p] = mapping[a.clusters[i]] ?? GRASS;
      weights[p] = 1;
    }
    const s = strokes[i];
    if (s < NUM_LABELS) {
      let v = strokeVotes.get(p);
      if (!v) strokeVotes.set(p, (v = new Array<number>(NUM_LABELS).fill(0)));
      v[s]++;
    }
  }
  if (strokeVotes.size === 0) return null;
  for (const [p, v] of strokeVotes) {
    let best = 0;
    for (let c = 1; c < NUM_LABELS; c++) if (v[c] > v[best]) best = c;
    labels[p] = best;
    weights[p] = strokeWeight;
  }
  return { labels, weights };
}

/** Patch predictions -> per-cell labels. */
export function patchesToCells(pred: Uint8Array, a: Analysis): Uint8Array {
  const toPatch = cellToPatch(a.width, a.height, a.patchWidth, a.patchHeight);
  return Uint8Array.from(toPatch, (p) => pred[p]);
}

/** Distinct colours for cluster overlays. */
export const CLUSTER_COLORS: [number, number, number][] = [
  [230, 25, 75],
  [60, 180, 75],
  [255, 225, 25],
  [0, 130, 200],
  [245, 130, 48],
  [145, 30, 180],
  [70, 240, 240],
  [240, 50, 230],
  [210, 245, 60],
  [250, 190, 212],
  [0, 128, 128],
  [170, 110, 40],
  [128, 0, 0],
  [170, 255, 195],
  [128, 128, 0],
  [0, 0, 128],
  [255, 215, 180],
  [100, 100, 100],
  [255, 250, 200],
  [0, 70, 30],
];

export const LABEL_NAMES = ["Open sea", "Shallow water", "Beach", "Grassland", "Forest", "Hills", "Mountains", "Lettering", "Lines & symbols"];
