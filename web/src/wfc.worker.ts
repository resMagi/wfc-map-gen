/// <reference lib="webworker" />
import init, { WfcGenerator, WfcModel, land_mask, sample_map } from "./wasm/pkg/wfc_core.js";
import type { FromWorker, GenerateConfig, RunState, Stats, ToWorker } from "./protocol";

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: FromWorker, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);

let model: WfcModel | null = null;
let generator: WfcGenerator | null = null;
let runId = 0;
let stepsPerFrame = 0;
let started = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

const ready = init().then(() => post({ type: "ready" }));

function readStats(g: WfcGenerator): Stats {
  const s = g.stats();
  return {
    steps: s[0],
    backtracks: s[1],
    resets: s[2],
    chunks: s[3],
    chunkCells: s[4],
    singleCells: s[5],
    relaxed: s[6],
    undecided: s[7],
  };
}

function report(state: RunState) {
  if (!generator) return;
  const classes = generator.classes();
  const chunks = generator.chunks();
  post(
    { type: "progress", id: runId, state, classes, chunks, stats: readStats(generator), ms: performance.now() - started },
    [classes.buffer, chunks.buffer],
  );
}

function stop() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function tick() {
  timer = null;
  if (!generator) return;
  let status = 0;
  if (stepsPerFrame > 0) {
    status = generator.run(stepsPerFrame);
  } else {
    const t0 = performance.now();
    do {
      status = generator.run(25);
    } while (status === 0 && performance.now() - t0 < 40);
  }
  if (status === 0) {
    report("running");
    timer = setTimeout(tick, stepsPerFrame > 0 ? 16 : 0);
  } else {
    report(status === 1 ? "done" : "failed");
  }
}

function startRun(id: number) {
  stop();
  runId = id;
  started = performance.now();
  report("running");
  timer = setTimeout(tick, 0);
}

function generate(id: number, config: GenerateConfig, allowed: Uint32Array) {
  if (!model) throw new Error("model not ready");
  generator?.free();
  generator = new WfcGenerator(
    model,
    config.width,
    config.height,
    config.seed >>> 0,
    config.chunkMax,
    config.chunkNoise,
    config.copyPenalty,
  );
  generator.set_constraints(allowed);
  generator.reset();
  stepsPerFrame = config.stepsPerFrame;
  startRun(id);
}

ctx.onmessage = async (e: MessageEvent<ToWorker>) => {
  await ready;
  const msg = e.data;
  try {
    switch (msg.type) {
      case "model": {
        const t0 = performance.now();
        const { patternSize, sampleSeed, sampleSize } = msg.config;
        const sample = sample_map(sampleSize, sampleSize, sampleSeed >>> 0);
        model?.free();
        model = new WfcModel(sample, sampleSize, sampleSize, patternSize, false, 1);
        post({ type: "model", patternCount: model.pattern_count, sample, sampleSize, ms: performance.now() - t0 });
        break;
      }
      case "generate":
        generate(msg.id, msg.config, msg.allowed);
        break;
      case "regenerate":
        if (!generator) break;
        stop();
        generator.regenerate(msg.mask);
        stepsPerFrame = msg.stepsPerFrame;
        startRun(msg.id);
        break;
      case "landMask":
        post({ type: "landMask", mask: land_mask(msg.width, msg.height, msg.seed >>> 0, msg.landRatio) });
        break;
      case "stop":
        stop();
        report("stopped");
        break;
    }
  } catch (err) {
    stop();
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
