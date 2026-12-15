/** Where the rules are learned from. */
export type TemplateSource =
  | { kind: "noise"; seed: number; size: number }
  /** The loaded image template, with the (possibly edited) grids. */
  | { kind: "image"; classes: Uint8Array; excluded: Uint8Array };

export interface ModelConfig {
  source: TemplateSource;
  patternSize: number;
  /** 1 = patterns as drawn, 8 = also rotated and mirrored. */
  symmetry: number;
}

export interface GenerateConfig {
  width: number;
  height: number;
  seed: number;
  chunkMax: number;
  chunkNoise: number;
  copyPenalty: number;
  /** Target share per class (-1 = not regulated). */
  targets: number[];
  /** 0 = density control off. */
  densityStrength: number;
  /** Block size of regional budgets; 0 = one global target. */
  regionSize: number;
  /** Observations per animation frame; 0 = as fast as possible. */
  stepsPerFrame: number;
}

export type ToWorker =
  | { type: "loadTemplate"; bitmap: ImageBitmap; cellsAcross: number }
  | { type: "model"; config: ModelConfig }
  | { type: "generate"; id: number; config: GenerateConfig; allowed: Uint32Array }
  | { type: "regenerate"; id: number; mask: Uint8Array; stepsPerFrame: number }
  | { type: "render"; id: number; seed: number; tone: number }
  | { type: "landMask"; width: number; height: number; seed: number; landRatio: number }
  | { type: "stop" };

export interface Stats {
  steps: number;
  backtracks: number;
  resets: number;
  chunks: number;
  chunkCells: number;
  singleCells: number;
  relaxed: number;
  undecided: number;
}

export type RunState = "running" | "done" | "failed" | "stopped";

export type FromWorker =
  | { type: "ready" }
  | {
      type: "template";
      width: number;
      height: number;
      cellPx: number;
      classes: Uint8Array;
      excluded: Uint8Array;
      ms: number;
    }
  | {
      type: "model";
      patternCount: number;
      sample: Uint8Array;
      sampleWidth: number;
      sampleHeight: number;
      ms: number;
    }
  | {
      type: "progress";
      id: number;
      state: RunState;
      classes: Uint8Array;
      chunks: Uint32Array;
      counts: Uint32Array;
      stats: Stats;
      ms: number;
    }
  | { type: "art"; id: number; bitmap: ImageBitmap; ms: number }
  /** Regional budgets of a run: target share per block and class. */
  | { type: "plan"; id: number; plan: Float64Array; width: number; height: number; blockSize: number }
  | { type: "landMask"; mask: Uint8Array }
  | { type: "error"; message: string };

/** Messages to the AI analysis worker (analyse.worker.ts). */
export type AnalyseToWorker =
  | { type: "analyse"; bitmap: ImageBitmap; width: number; height: number }
  /** Train on patch labels (-1 = none) and predict a label per patch. */
  | { type: "learn"; labels: Int32Array; weights: Float32Array; classes: number; seed: number };

export type AnalyseFromWorker =
  | { type: "progress"; stage: string; done: number; total: number }
  | {
      type: "result";
      width: number;
      height: number;
      patchWidth: number;
      patchHeight: number;
      /** Cluster per template cell. */
      clusters: Uint8Array;
      clusterCount: number;
      /** Text share per template cell. */
      text: Float32Array;
      /** Mean colour per template cell (rgb 0..1). */
      color: Float32Array;
      /** Drawing density per template cell. */
      edge: Float32Array;
      /** Mean ink colour per template cell (rgb 0..1, -1 = no ink). */
      ink: Float32Array;
      /** How unusual each cell looks (feature distance to the nearest common pattern). */
      unusual: Float32Array;
      ms: number;
    }
  | { type: "learned"; pred: Uint8Array; ms: number }
  | { type: "error"; message: string };
