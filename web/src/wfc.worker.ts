/// <reference lib="webworker" />
import init, { WfcGenerator, WfcModel, WfcTemplate, land_mask, sample_map } from "./wasm/pkg/wfc_core.js";
import type { FromWorker, GenerateConfig, ModelConfig, RunState, Stats, ToWorker } from "./protocol";

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: FromWorker, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);

/** Largest template cell in pixels; bigger images are scaled down. */
const MAX_CELL_PX = 24;
const MIN_CELL_PX = 8;

let template: WfcTemplate | null = null;
let model: WfcModel | null = null;
/** Whether the current model was learned from `template` (render hints valid). */
let modelFromTemplate = false;
let generator: WfcGenerator | null = null;
const generatorSize = { w: 0, h: 0 };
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
  const counts = generator.class_counts();
  post(
    {
      type: "progress",
      id: runId,
      state,
      classes,
      chunks,
      counts,
      stats: readStats(generator),
      ms: performance.now() - started,
    },
    [classes.buffer, chunks.buffer, counts.buffer],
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
  generator.set_density(Float64Array.from(config.targets), config.densityStrength, config.regionSize);
  generator.reset();
  const plan = generator.region_plan();
  post(
    {
      type: "plan",
      id,
      plan,
      width: generator.region_width,
      height: generator.region_height,
      blockSize: config.regionSize,
    },
    [plan.buffer],
  );
  stepsPerFrame = config.stepsPerFrame;
  startRun(id);
}

async function loadTemplate(bitmap: ImageBitmap, cellsAcross: number) {
  const t0 = performance.now();
  // Pick a cell size close to the image's own resolution, but cap it so
  // the template stays manageable in memory.
  const cellPx = Math.max(MIN_CELL_PX, Math.min(MAX_CELL_PX, Math.floor(bitmap.width / cellsAcross)));
  const width = Math.max(8, Math.round(cellsAcross));
  const height = Math.max(8, Math.round((bitmap.height / bitmap.width) * width));
  const canvas = new OffscreenCanvas(width * cellPx, height * cellPx);
  const g = canvas.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const rgba = g.getImageData(0, 0, canvas.width, canvas.height).data;
  template?.free();
  template = new WfcTemplate(new Uint8Array(rgba.buffer), width, height, cellPx);
  const classes = template.classes();
  const excluded = template.excluded();
  post(
    { type: "template", width, height, cellPx, classes, excluded, ms: performance.now() - t0 },
    [classes.buffer, excluded.buffer],
  );
}

function buildModel(config: ModelConfig) {
  const t0 = performance.now();
  let sample: Uint8Array;
  let w: number;
  let h: number;
  if (config.source.kind === "noise") {
    w = h = config.source.size;
    sample = sample_map(w, h, config.source.seed >>> 0);
    modelFromTemplate = false;
  } else {
    if (!template) throw new Error("no template image loaded");
    template.set_classes(config.source.classes);
    template.set_excluded(config.source.excluded);
    w = template.width;
    h = template.height;
    sample = config.source.classes;
    modelFromTemplate = true;
  }
  model?.free();
  model = null;
  model = new WfcModel(sample, w, h, config.patternSize, false, config.symmetry);
  post({
    type: "model",
    patternCount: model.pattern_count,
    sample,
    sampleWidth: w,
    sampleHeight: h,
    ms: performance.now() - t0,
  });
}

async function render(id: number, seed: number, tone: number) {
  if (!generator || !template) return;
  const t0 = performance.now();
  const classes = generator.classes();
  if (classes.some((c) => c >= 128)) return; // not finished
  const s = template.cell_px;
  const w = generatorSize.w;
  const h = generatorSize.h;
  const hints = modelFromTemplate ? generator.template_sources(template.width) : new Int32Array(0);
  const rgba = template.render(classes, w, h, hints, Math.max(2, Math.round(s / 4)), seed >>> 0, tone);
  const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer), w * s, h * s));
  post({ type: "art", id, bitmap, ms: performance.now() - t0 }, [bitmap]);
}

ctx.onmessage = async (e: MessageEvent<ToWorker>) => {
  await ready;
  const msg = e.data;
  try {
    switch (msg.type) {
      case "loadTemplate":
        await loadTemplate(msg.bitmap, msg.cellsAcross);
        break;
      case "model":
        buildModel(msg.config);
        break;
      case "generate":
        generatorSize.w = msg.config.width;
        generatorSize.h = msg.config.height;
        generate(msg.id, msg.config, msg.allowed);
        break;
      case "regenerate":
        if (!generator) break;
        stop();
        generator.regenerate(msg.mask);
        stepsPerFrame = msg.stepsPerFrame;
        startRun(msg.id);
        break;
      case "render":
        await render(msg.id, msg.seed, msg.tone);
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
