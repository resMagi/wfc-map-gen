export interface ModelConfig {
  patternSize: number;
  sampleSeed: number;
  sampleSize: number;
}

export interface GenerateConfig {
  width: number;
  height: number;
  seed: number;
  chunkMax: number;
  chunkNoise: number;
  copyPenalty: number;
  /** Observations per animation frame; 0 = as fast as possible. */
  stepsPerFrame: number;
}

export type ToWorker =
  | { type: "model"; config: ModelConfig }
  | { type: "generate"; id: number; config: GenerateConfig; allowed: Uint32Array }
  | { type: "regenerate"; id: number; mask: Uint8Array; stepsPerFrame: number }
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
  | { type: "model"; patternCount: number; sample: Uint8Array; sampleSize: number; ms: number }
  | {
      type: "progress";
      id: number;
      state: RunState;
      classes: Uint8Array;
      chunks: Uint32Array;
      stats: Stats;
      ms: number;
    }
  | { type: "landMask"; mask: Uint8Array }
  | { type: "error"; message: string };
