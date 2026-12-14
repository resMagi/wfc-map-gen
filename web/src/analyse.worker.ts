/// <reference lib="webworker" />
// AI analysis of a template image, entirely in the browser:
// - DINOv2-small patch features, grouped into clusters (k-means),
// - the PP-OCR text detector's probability map, as a text share per cell.
// The features stay here so a classifier can be trained on them from the
// user's strokes later.
import * as ort from "onnxruntime-web/wasm";
import ortWasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import init, { kmeans, train_classifier } from "./wasm/pkg/wfc_core.js";
import type { AnalyseFromWorker, AnalyseToWorker } from "./protocol";

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: AnalyseFromWorker, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);

ort.env.wasm.wasmPaths = { wasm: ortWasm };
// Threads need a cross-origin isolated page (COOP/COEP headers).
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

const DINO_URL =
  import.meta.env.VITE_DINO_URL ?? "https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx";
const OCR_URL = new URL(`${import.meta.env.BASE_URL}models/ppocr-det-v3.onnx`, self.location.href).href;
const CACHE = "wfc-models-v1";

const DIM = 384;
const PATCH = 14;
const TILE = 224;
/** Tile stride in patches: neighbouring tiles overlap by 4 patches. */
const STRIDE = 12;
/** Feature grid width cap; larger templates share one patch between cells. */
const MAX_PATCHES = 200;
/** Original image pixels per patch: DINOv2 needs some context per patch. */
const SOURCE_PX_PER_PATCH = 8;
const CLUSTERS = 14;
/** Colour bins per channel for the rare-colour measure. */
const BINS = 16;
/** Pixels in the least common colours making up this share of a cluster are "rare". */
const RARE_MASS = 0.02;
const OCR_TILE = 960;
const OCR_OVERLAP = 96;
const TEXT_PROB = 0.3;

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

let features: Float32Array | null = null;
let patches = 0;
const ready = init();

async function fetchModel(url: string, label: string): Promise<Uint8Array> {
  const cache = "caches" in self ? await caches.open(CACHE).catch(() => null) : null;
  const hit = await cache?.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`could not download ${label} (${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    post({ type: "progress", stage: `Downloading ${label}`, done: got, total });
  }
  const bytes = new Uint8Array(got);
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  await cache?.put(url, new Response(bytes, { headers: { "content-type": "application/octet-stream" } })).catch(() => {});
  return bytes;
}

function pixels(bitmap: ImageBitmap, w: number, h: number): Uint8ClampedArray {
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(bitmap, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}

/** Tile origins covering `size` with tiles of `tile`, the last one flush with the edge. */
function origins(size: number, tile: number, step: number): number[] {
  const out: number[] = [];
  for (let o = 0; o + tile < size; o += step) out.push(o);
  out.push(Math.max(0, size - tile));
  return [...new Set(out)];
}

async function dinoFeatures(bitmap: ImageBitmap, pw: number, ph: number): Promise<Float32Array> {
  const session = await ort.InferenceSession.create(await fetchModel(DINO_URL, "image model"));
  const W = pw * PATCH;
  const H = ph * PATCH;
  const px = pixels(bitmap, W, H);
  const acc = new Float32Array(pw * ph * DIM);
  const cnt = new Float32Array(pw * ph);
  const xs = origins(pw, 16, STRIDE);
  const ys = origins(ph, 16, STRIDE);
  const input = new Float32Array(3 * TILE * TILE);
  let done = 0;
  for (const ty of ys) {
    for (const tx of xs) {
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const s = ((ty * PATCH + y) * W + tx * PATCH + x) * 4;
          for (let c = 0; c < 3; c++) input[c * TILE * TILE + y * TILE + x] = (px[s + c] / 255 - MEAN[c]) / STD[c];
        }
      }
      const out = await session.run({ pixel_values: new ort.Tensor("float32", input, [1, 3, TILE, TILE]) });
      const f = out.last_hidden_state.data as Float32Array;
      for (let py = 0; py < 16; py++) {
        for (let pxi = 0; pxi < 16; pxi++) {
          const p = tx + pxi + (ty + py) * pw;
          const src = (1 + pxi + py * 16) * DIM;
          for (let d = 0; d < DIM; d++) acc[p * DIM + d] += f[src + d];
          cnt[p]++;
        }
      }
      post({ type: "progress", stage: "Reading the map", done: ++done, total: xs.length * ys.length });
    }
  }
  for (let p = 0; p < pw * ph; p++) for (let d = 0; d < DIM; d++) acc[p * DIM + d] /= cnt[p];
  await session.release();
  return acc;
}

interface CellStats {
  /** Share of every template cell the text detector marks as text. */
  text: Float32Array;
  /** Mean colour per cell, 3 floats 0..1. */
  color: Float32Array;
  /** Mean absolute luminance step between neighbouring pixels: how much is drawn in the cell. */
  edge: Float32Array;
  /** Mean colour of the cell's ink (pixels clearly darker than the cell), 3 floats; -1 = no ink. */
  ink: Float32Array;
  /** The pixels the stats were taken from, `cs` per cell. */
  px: Uint8ClampedArray;
  cs: number;
}

/** A pixel this much darker than its cell's mean counts as ink. */
const INK_CONTRAST = 0.12;

/** Colour, drawing density and text share of every template cell. */
async function cellStats(bitmap: ImageBitmap, width: number, height: number): Promise<CellStats> {
  const session = await ort.InferenceSession.create(await fetchModel(OCR_URL, "text detector"));
  // Text works best near the image's own resolution: 8..16 px per cell.
  const cs = Math.max(8, Math.min(16, Math.floor(bitmap.width / width)));
  const W = width * cs;
  const H = height * cs;
  const px = pixels(bitmap, W, H);
  const hits = new Uint32Array(width * height);
  const xs = origins(W, OCR_TILE, OCR_TILE - OCR_OVERLAP);
  const ys = origins(H, OCR_TILE, OCR_TILE - OCR_OVERLAP);
  const prob = new Float32Array(W * H);
  let done = 0;
  for (const oy of ys) {
    for (const ox of xs) {
      const w = Math.min(OCR_TILE, W - ox);
      const h = Math.min(OCR_TILE, H - oy);
      const tw = Math.ceil(w / 32) * 32;
      const th = Math.ceil(h / 32) * 32;
      const input = new Float32Array(3 * tw * th);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const s = ((oy + y) * W + ox + x) * 4;
          // PaddleOCR expects BGR.
          for (let c = 0; c < 3; c++) input[c * tw * th + y * tw + x] = (px[s + 2 - c] / 255 - MEAN[c]) / STD[c];
        }
      }
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, th, tw]) });
      const p = out[session.outputNames[0]].data as Float32Array;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (oy + y) * W + ox + x;
          prob[i] = Math.max(prob[i], p[y * tw + x]);
        }
      }
      post({ type: "progress", stage: "Finding text", done: ++done, total: xs.length * ys.length });
    }
  }
  for (let y = 0; y < H; y++) {
    const cy = Math.floor(y / cs);
    for (let x = 0; x < W; x++) if (prob[y * W + x] > TEXT_PROB) hits[Math.floor(x / cs) + cy * width]++;
  }
  await session.release();
  const n = width * height;
  const color = new Float32Array(n * 3);
  const edge = new Float32Array(n);
  const lum = (i: number) => 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  for (let y = 0; y < H; y++) {
    const cy = Math.floor(y / cs);
    for (let x = 0; x < W; x++) {
      const c = Math.floor(x / cs) + cy * width;
      const i = (y * W + x) * 4;
      color[c * 3] += px[i];
      color[c * 3 + 1] += px[i + 1];
      color[c * 3 + 2] += px[i + 2];
      const l = lum(i);
      if (x + 1 < W) edge[c] += Math.abs(lum(i + 4) - l);
      if (y + 1 < H) edge[c] += Math.abs(lum(i + W * 4) - l);
    }
  }
  const area = cs * cs;
  for (let c = 0; c < n * 3; c++) color[c] /= 255 * area;
  for (let c = 0; c < n; c++) edge[c] /= 255 * area;
  // Ink: pixels clearly darker than their cell.
  const ink = new Float32Array(n * 3);
  const inkCount = new Uint32Array(n);
  for (let y = 0; y < H; y++) {
    const cy = Math.floor(y / cs);
    for (let x = 0; x < W; x++) {
      const c = Math.floor(x / cs) + cy * width;
      const i = (y * W + x) * 4;
      const mean = 0.299 * color[c * 3] + 0.587 * color[c * 3 + 1] + 0.114 * color[c * 3 + 2];
      if (lum(i) / 255 > mean - INK_CONTRAST) continue;
      inkCount[c]++;
      for (let k = 0; k < 3; k++) ink[c * 3 + k] += px[i + k] / 255;
    }
  }
  for (let c = 0; c < n; c++) for (let k = 0; k < 3; k++) ink[c * 3 + k] = inkCount[c] ? ink[c * 3 + k] / inkCount[c] : -1;
  return { text: Float32Array.from(hits, (h) => h / area), color, edge, ink, px, cs };
}

/**
 * How unusual each cell looks within its cluster: the share of its pixels
 * whose colour is among the cluster's rarest (the colours that together make
 * up only RARE_MASS of the cluster's pixels). Stray letters, dotted lines and
 * symbols are rare colours in otherwise plain terrain, whatever the palette.
 */
function rareColours(
  px: Uint8ClampedArray,
  cs: number,
  width: number,
  height: number,
  clusters: Uint8Array,
  k: number,
): Float32Array {
  const W = width * cs;
  const H = height * cs;
  const bin = (i: number) => ((px[i] >> 4) << 8) | ((px[i + 1] >> 4) << 4) | (px[i + 2] >> 4);
  const nb = BINS * BINS * BINS;
  // Cluster k is the whole map: a colour rare on the whole map is rare in
  // every cluster too (a cluster can consist mostly of lines and dots).
  const hist = new Uint32Array((k + 1) * nb);
  const total = new Uint32Array(k + 1);
  for (let y = 0; y < H; y++) {
    const row = Math.floor(y / cs) * width;
    for (let x = 0; x < W; x++) {
      const c = clusters[row + Math.floor(x / cs)];
      const b = bin((y * W + x) * 4);
      hist[c * nb + b]++;
      hist[k * nb + b]++;
      total[c]++;
      total[k]++;
    }
  }
  // Per cluster: the count below which a bin is rare.
  const rare = new Uint8Array((k + 1) * nb);
  for (let c = 0; c <= k; c++) {
    const counts = Array.from(hist.subarray(c * nb, (c + 1) * nb)).filter((v) => v > 0);
    counts.sort((a, b) => a - b);
    let mass = 0;
    let limit = 0;
    for (const v of counts) {
      if (mass + v > total[c] * RARE_MASS) break;
      mass += v;
      limit = v;
    }
    for (let b = 0; b < nb; b++) {
      const v = hist[c * nb + b];
      if (v > 0 && v <= limit) rare[c * nb + b] = 1;
    }
  }
  // Rare pixels per cell, judged by the cell's own cluster...
  const hits = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = Math.floor(y / cs) * width;
    for (let x = 0; x < W; x++) {
      const b = bin((y * W + x) * 4);
      hits[y * W + x] = rare[clusters[row + Math.floor(x / cs)] * nb + b] | rare[k * nb + b];
    }
  }
  // ...counted over the block the renderer copies for a cell: the cell plus
  // half a cell around it, so a dot on a cell border counts for both cells.
  const sat = new Uint32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let line = 0;
    for (let x = 0; x < W; x++) {
      line += hits[y * W + x];
      sat[(y + 1) * (W + 1) + x + 1] = sat[y * (W + 1) + x + 1] + line;
    }
  }
  const m = Math.floor(cs / 2);
  const out = new Float32Array(width * height);
  for (let cy = 0; cy < height; cy++) {
    for (let cx = 0; cx < width; cx++) {
      const x0 = Math.max(0, cx * cs - m);
      const y0 = Math.max(0, cy * cs - m);
      const x1 = Math.min(W, (cx + 1) * cs + m);
      const y1 = Math.min(H, (cy + 1) * cs + m);
      const sum = sat[y1 * (W + 1) + x1] - sat[y0 * (W + 1) + x1] - sat[y1 * (W + 1) + x0] + sat[y0 * (W + 1) + x0];
      out[cx + cy * width] = sum / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

async function analyse(bitmap: ImageBitmap, width: number, height: number) {
  const t0 = performance.now();
  const pw = Math.max(16, Math.min(width, MAX_PATCHES, Math.round(bitmap.width / SOURCE_PX_PER_PATCH)));
  const ph = Math.max(16, Math.round((height / width) * pw));
  features = await dinoFeatures(bitmap, pw, ph);
  patches = pw * ph;
  const { text, color, edge, ink, px: statPx, cs } = await cellStats(bitmap, width, height);
  bitmap.close();
  post({ type: "progress", stage: "Grouping", done: 0, total: 1 });
  const patchClusters = kmeans(features, patches, DIM, CLUSTERS, 1);
  const clusters = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const py = Math.min(ph - 1, Math.floor(((y + 0.5) * ph) / height));
    for (let x = 0; x < width; x++) {
      const px = Math.min(pw - 1, Math.floor(((x + 0.5) * pw) / width));
      clusters[x + y * width] = patchClusters[px + py * pw];
    }
  }
  const unusual = rareColours(statPx, cs, width, height, clusters, CLUSTERS);
  post(
    {
      type: "result",
      width,
      height,
      patchWidth: pw,
      patchHeight: ph,
      clusters,
      clusterCount: CLUSTERS,
      text,
      color,
      edge,
      ink,
      unusual,
      ms: performance.now() - t0,
    },
    [clusters.buffer, text.buffer, color.buffer, edge.buffer, ink.buffer, unusual.buffer],
  );
}

ctx.onmessage = async (e: MessageEvent<AnalyseToWorker>) => {
  await ready;
  const msg = e.data;
  try {
    if (msg.type === "analyse") {
      await analyse(msg.bitmap, msg.width, msg.height);
    } else if (msg.type === "learn") {
      if (!features) throw new Error("analyse the template first");
      const t0 = performance.now();
      const pred = train_classifier(features, patches, DIM, msg.labels, msg.weights, msg.classes, msg.seed >>> 0);
      post({ type: "learned", pred, ms: performance.now() - t0 }, [pred.buffer]);
    }
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
