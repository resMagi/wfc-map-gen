import { CLASS_COLORS, FOREST, HILLS, MOUNTAIN, NUM_CLASSES, PAINT_COLORS, PAPER } from "./terrain";

export interface MapLayers {
  width: number;
  height: number;
  classes: Uint8Array | null;
  chunks: Uint32Array | null;
  paint: Uint8Array;
  magic: Uint8Array | null;
  /** Rendered map in the template's art style; replaces the class colours. */
  art?: CanvasImageSource | null;
  /** Regional budgets to overlay. */
  plan?: RegionPlan | null;
}

export interface RegionPlan {
  plan: Float64Array;
  width: number;
  height: number;
  blockSize: number;
}

export interface RenderOptions {
  cellPx: number;
  showPaint: boolean;
  showChunks: boolean;
  showSymbols: boolean;
}

function hash(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Paint the class grid into an ImageData, one pixel per cell. */
export function classesToImage(classes: Uint8Array | null, width: number, height: number): ImageData {
  const img = new ImageData(width, height);
  const d = img.data;
  for (let i = 0; i < width * height; i++) {
    const c = classes ? classes[i] : 255;
    let rgb = PAPER;
    let shade = 1;
    if (c < 128) {
      rgb = CLASS_COLORS[c];
      shade = 0.94 + hash(i % width, (i / width) | 0) * 0.08;
    } else if (c !== 255) {
      // open, but its class is already certain: half-tone towards paper
      const col = CLASS_COLORS[c - 128];
      rgb = [(col[0] + PAPER[0]) / 2, (col[1] + PAPER[1]) / 2, (col[2] + PAPER[2]) / 2];
    }
    d[i * 4] = rgb[0] * shade;
    d[i * 4 + 1] = rgb[1] * shade;
    d[i * 4 + 2] = rgb[2] * shade;
    d[i * 4 + 3] = 255;
  }
  return img;
}

const scratch = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(1, 1) : null;

export function renderMap(ctx: CanvasRenderingContext2D, layers: MapLayers, opts: RenderOptions) {
  const { width, height, classes } = layers;
  const px = opts.cellPx;
  ctx.canvas.width = width * px;
  ctx.canvas.height = height * px;

  if (layers.art) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(layers.art, 0, 0, width * px, height * px);
  } else if (scratch) {
    const img = classesToImage(classes, width, height);
    scratch.width = width;
    scratch.height = height;
    scratch.getContext("2d")!.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(scratch, 0, 0, width * px, height * px);
  }

  if (classes && !layers.art && opts.showSymbols && px >= 5) drawSymbols(ctx, classes, width, height, px);
  if (opts.showPaint) drawCells(ctx, layers.paint, width, height, px, (v) => PAINT_COLORS[v] ?? null);
  if (layers.magic) drawCells(ctx, layers.magic, width, height, px, (v) => (v ? "rgba(170, 60, 220, 0.35)" : null));
  if (layers.plan) drawPlan(ctx, layers.plan, px);
  if (layers.chunks && opts.showChunks) drawChunkEdges(ctx, layers.chunks, width, height, px);
}

function drawCells(
  ctx: CanvasRenderingContext2D,
  layer: Uint8Array,
  width: number,
  height: number,
  px: number,
  color: (v: number) => string | null,
) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = color(layer[x + y * width]);
      if (!c) continue;
      ctx.fillStyle = c;
      ctx.fillRect(x * px, y * px, px, px);
    }
  }
}

function drawChunkEdges(ctx: CanvasRenderingContext2D, chunks: Uint32Array, width: number, height: number, px: number) {
  ctx.strokeStyle = "rgba(160, 20, 20, 0.55)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = chunks[x + y * width];
      if (x + 1 < width && chunks[x + 1 + y * width] !== c && (c || chunks[x + 1 + y * width])) {
        ctx.moveTo((x + 1) * px + 0.5, y * px);
        ctx.lineTo((x + 1) * px + 0.5, (y + 1) * px);
      }
      if (y + 1 < height && chunks[x + (y + 1) * width] !== c && (c || chunks[x + (y + 1) * width])) {
        ctx.moveTo(x * px, (y + 1) * px + 0.5);
        ctx.lineTo((x + 1) * px, (y + 1) * px + 0.5);
      }
    }
  }
  ctx.stroke();
}

/** Simple hand-drawn style glyphs for mountains, hills and forests. */
function drawSymbols(ctx: CanvasRenderingContext2D, classes: Uint8Array, width: number, height: number, px: number) {
  ctx.lineWidth = Math.max(1, px / 6);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = classes[x + y * width];
      const r = hash(x * 7 + 3, y * 13 + 1);
      const cx = (x + 0.5) * px;
      const cy = (y + 0.5) * px;
      if (c === MOUNTAIN && (x + 2 * y) % 3 === 0) {
        const s = px * (1.1 + r * 0.5);
        ctx.fillStyle = "rgba(240, 232, 214, 0.9)";
        ctx.strokeStyle = "rgba(60, 45, 35, 0.9)";
        ctx.beginPath();
        ctx.moveTo(cx - s, cy + s * 0.6);
        ctx.lineTo(cx, cy - s);
        ctx.lineTo(cx + s, cy + s * 0.6);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(cx, cy - s);
        ctx.lineTo(cx + s * 0.25, cy + s * 0.6);
        ctx.stroke();
      } else if (c === HILLS && (x + y) % 3 === 0 && r > 0.3) {
        ctx.strokeStyle = "rgba(90, 70, 45, 0.8)";
        ctx.beginPath();
        ctx.arc(cx, cy + px * 0.4, px * 0.8, Math.PI * 1.1, Math.PI * 1.9);
        ctx.stroke();
      } else if (c === FOREST && (x + y) % 2 === 0 && r > 0.25) {
        const s = px * 0.6;
        ctx.fillStyle = "rgba(40, 80, 35, 0.85)";
        ctx.beginPath();
        ctx.arc(cx, cy - s * 0.3, s * 0.7, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillRect(cx - s * 0.1, cy, s * 0.2, s * 0.6);
      }
    }
  }
}

/** Planned mountain (brown) and forest (green) share per region block. */
function drawPlan(ctx: CanvasRenderingContext2D, p: RegionPlan, px: number) {
  const s = p.blockSize * px;
  for (let b = 0; b < p.width * p.height; b++) {
    const x = (b % p.width) * s;
    const y = Math.floor(b / p.width) * s;
    const mountains = Math.max(0, p.plan[b * NUM_CLASSES + MOUNTAIN]) + Math.max(0, p.plan[b * NUM_CLASSES + HILLS]);
    const forest = Math.max(0, p.plan[b * NUM_CLASSES + FOREST]);
    if (mountains > 0.02) {
      ctx.fillStyle = `rgba(110, 50, 20, ${Math.min(0.7, mountains * 1.2)})`;
      ctx.fillRect(x, y, s, s);
    }
    if (forest > 0.02) {
      ctx.fillStyle = `rgba(20, 110, 40, ${Math.min(0.6, forest * 1.2)})`;
      ctx.fillRect(x, y, s, s);
    }
  }
}
