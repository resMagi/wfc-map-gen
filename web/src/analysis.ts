// Turns the AI analysis of a template (feature clusters, text detector) into
// the template's class grid and exclusion flags. Pure functions, see
// analysis.test.ts.
import { FOREST, GRASS, HILLS, MOUNTAIN, NUM_CLASSES } from "./terrain";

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
  /** Label per cell predicted from strokes, if trained. */
  learned: Uint8Array | null;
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

/**
 * Suggest a label per cluster: lettering when the text detector fires on most
 * of it, otherwise the class the colour heuristic gave most of its cells.
 */
export function suggestMapping(
  clusters: Uint8Array,
  clusterCount: number,
  text: Float32Array,
  heuristic: Uint8Array,
  heuristicExcluded: Uint8Array,
): number[] {
  const votes = Array.from({ length: clusterCount }, () => new Array<number>(NUM_LABELS).fill(0));
  const size = new Array<number>(clusterCount).fill(0);
  const textCells = new Array<number>(clusterCount).fill(0);
  for (let i = 0; i < clusters.length; i++) {
    const k = clusters[i];
    size[k]++;
    if (text[i] > TEXT_CELL) textCells[k]++;
    votes[k][heuristicExcluded[i] === Excluded.Lettering ? LETTERING : heuristic[i]]++;
  }
  return votes.map((v, k) => {
    if (size[k] > 0 && textCells[k] / size[k] > TEXT_CLUSTER) return LETTERING;
    let best = GRASS;
    for (let c = 0; c < NUM_LABELS; c++) if (v[c] > v[best]) best = c;
    return best;
  });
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
  textDilate = 1,
): { classes: Uint8Array; excluded: Uint8Array } {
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
  return { classes, excluded };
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
];

export const LABEL_NAMES = ["Open sea", "Shallow water", "Beach", "Grassland", "Forest", "Hills", "Mountains", "Lettering", "Lines & symbols"];
