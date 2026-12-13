import { ALL_MASK, DEEP_WATER, LAND_MASK, PAINT_MASK, Paint } from "./terrain";

export interface Grid {
  width: number;
  height: number;
}

export type Point = { x: number; y: number };

/** Paint a filled circle of `value` (cell coordinates). */
export function stampCircle(layer: Uint8Array, g: Grid, cx: number, cy: number, radius: number, value: number) {
  const r = Math.max(0.5, radius);
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(g.width - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(g.height - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r * r) layer[x + y * g.width] = value;
    }
  }
}

/** Paint a stroke between two points with a round brush. */
export function stampLine(layer: Uint8Array, g: Grid, a: Point, b: Point, radius: number, value: number) {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.max(1, Math.ceil(dist / Math.max(0.5, radius * 0.5)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    stampCircle(layer, g, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, radius, value);
  }
}

/**
 * Fill the polygon described by a freehand outline. The outline is always
 * closed (last point joins the first), so a roughly drawn island ring
 * becomes a closed shape.
 */
export function fillOutline(layer: Uint8Array, g: Grid, points: Point[], value: number) {
  if (points.length < 3) return;
  for (let y = 0; y < g.height; y++) {
    const py = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      if (a.y <= py !== b.y <= py) {
        xs.push(a.x + ((py - a.y) / (b.y - a.y)) * (b.x - a.x));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil(xs[k] - 0.5));
      const to = Math.min(g.width - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = from; x <= to; x++) layer[x + y * g.width] = value;
    }
  }
}

/**
 * Turn the paint layer into per-cell allowed class masks for the solver.
 *
 * Cells within `slack` cells of a different paint get the union of both
 * masks, so the solver has room for a natural coastline (beach, shallow
 * water) instead of a hard pixel edge. Land next to water becomes "any".
 * With `unpaintedIsWater`, everything not painted counts as water, which
 * makes every painted island closed.
 */
export function buildConstraints(
  layer: Uint8Array,
  g: Grid,
  slack: number,
  unpaintedIsWater: boolean,
  deepWaterDistance = 0,
): Uint32Array {
  const { width, height } = g;
  const effective = (i: number) => {
    const v = layer[i];
    return v === Paint.None && unpaintedIsWater ? Paint.Water : v;
  };
  const out = new Uint32Array(width * height);
  const s = Math.max(0, Math.floor(slack));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = x + y * width;
      const v = effective(i);
      if (v === Paint.None) continue;
      let mask = PAINT_MASK[v];
      for (let yy = Math.max(0, y - s); yy <= Math.min(height - 1, y + s); yy++) {
        for (let xx = Math.max(0, x - s); xx <= Math.min(width - 1, x + s); xx++) {
          const o = effective(xx + yy * width);
          if (o !== Paint.None) mask |= PAINT_MASK[o];
        }
      }
      out[i] = mask === ALL_MASK ? 0 : mask;
    }
  }
  if (deepWaterDistance > 0) {
    // WFC has no sense of distance, so open sea would mix deep and shallow
    // water at random. Water far from any land may only be deep.
    const dist = distanceToLand(out, g);
    const deep = 1 << DEEP_WATER;
    for (let i = 0; i < out.length; i++) {
      if (out[i] !== 0 && (out[i] & LAND_MASK) === 0 && dist[i] >= deepWaterDistance) out[i] = deep;
    }
  }
  return out;
}

/** Chessboard distance from every cell to the nearest cell that may be land. */
function distanceToLand(allowed: Uint32Array, g: Grid): Uint32Array {
  const { width, height } = g;
  const dist = new Uint32Array(width * height).fill(0xffffffff);
  let frontier: number[] = [];
  for (let i = 0; i < allowed.length; i++) {
    if (allowed[i] === 0 || (allowed[i] & LAND_MASK) !== 0) {
      dist[i] = 0;
      frontier.push(i);
    }
  }
  for (let d = 1; frontier.length > 0; d++) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % width;
      const y = (i / width) | 0;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(height - 1, y + 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(width - 1, x + 1); xx++) {
          const j = xx + yy * width;
          if (dist[j] > d) {
            dist[j] = d;
            next.push(j);
          }
        }
      }
    }
    frontier = next;
  }
  return dist;
}

/** Cells set in `mask` grown by `steps` cells (4-neighbourhood). */
export function dilate(mask: Uint8Array, g: Grid, steps: number): Uint8Array {
  let cur = mask;
  for (let s = 0; s < steps; s++) {
    const next = cur.slice();
    for (let y = 0; y < g.height; y++) {
      for (let x = 0; x < g.width; x++) {
        if (!cur[x + y * g.width]) continue;
        if (x > 0) next[x - 1 + y * g.width] = 1;
        if (x < g.width - 1) next[x + 1 + y * g.width] = 1;
        if (y > 0) next[x + (y - 1) * g.width] = 1;
        if (y < g.height - 1) next[x + (y + 1) * g.width] = 1;
      }
    }
    cur = next;
  }
  return cur;
}
