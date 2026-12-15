//! Rendering a generated class map in the style of the template image
//! ("texture by numbers").
//!
//! The WFC solver only knows classes. This module picks, for every output
//! cell, a block of template pixels:
//!
//! 1. Candidates must have the same 3x3 class neighbourhood as the target
//!    cell (falling back to the 4-neighbourhood, then the class alone).
//!    This keeps e.g. the coastline drawn on the correct side.
//! 2. Among candidates, the one whose pixels best continue the blocks
//!    already placed (sum of squared differences in the overlap) wins.
//!    Continuing the neighbour's source ("coherence") and the solver's own
//!    chunk source get a bonus, so multi-cell drawings such as mountain
//!    ranges stay intact.
//! 3. Blocks overlap by `overlap` pixels and are joined along a minimum-error
//!    cut, as in image quilting.
//!
//! Blocks whose neighbourhood only contains "flip-safe" classes (water,
//! coast, plains) may also be used mirrored; drawings and lettering never are.

use std::collections::HashMap;

use crate::rng::Rng;

pub struct Template<'a> {
    pub classes: &'a [u8],
    pub width: usize,
    pub height: usize,
    /// RGB pixels, `width * cell_px` by `height * cell_px`.
    pub rgb: &'a [u8],
    pub cell_px: usize,
    /// Per cell: 0 = usable, 1 = never use (e.g. lettering),
    /// 2 = usable but never mirrored (contains ink that must keep its
    /// orientation). May be empty.
    pub excluded: &'a [u8],
}

pub struct SynthParams {
    pub overlap: usize,
    /// Bit mask of classes that may be mirrored.
    pub flip_safe: u32,
    /// Random candidates evaluated per cell (besides coherent ones).
    pub samples: usize,
    pub seed: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Cand {
    x: i32,
    y: i32,
    fx: bool,
    fy: bool,
}

fn label(classes: &[u8], w: usize, h: usize, x: i32, y: i32) -> u8 {
    let x = x.clamp(0, w as i32 - 1) as usize;
    let y = y.clamp(0, h as i32 - 1) as usize;
    classes[x + y * w]
}

/// Neighbourhood keys of a cell at three levels of detail. Offsets are
/// mirrored for flipped candidates, so a flipped block is filed under the
/// neighbourhood it shows after flipping.
fn keys(classes: &[u8], w: usize, h: usize, x: i32, y: i32, fx: bool, fy: bool) -> [u64; 3] {
    let sx = if fx { -1 } else { 1 };
    let sy = if fy { -1 } else { 1 };
    let mut k9 = 0u64;
    for dy in -1..=1 {
        for dx in -1..=1 {
            k9 = k9 << 4 | label(classes, w, h, x + dx * sx, y + dy * sy) as u64;
        }
    }
    let c = label(classes, w, h, x, y) as u64;
    let mut k5 = c;
    for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
        k5 = k5 << 4 | label(classes, w, h, x + dx * sx, y + dy * sy) as u64;
    }
    [k9 | 1 << 62, k5 | 2 << 62, c | 3 << 62]
}

struct Index {
    buckets: HashMap<u64, Vec<Cand>>,
}

impl Index {
    fn build(t: &Template, flip_safe: u32) -> Index {
        let (w, h) = (t.width as i32, t.height as i32);
        let mut buckets: HashMap<u64, Vec<Cand>> = HashMap::new();
        for y in 0..h {
            for x in 0..w {
                let ex = t.excluded.get((x + y * w) as usize).copied().unwrap_or(0);
                if ex == 1 {
                    continue;
                }
                let safe = ex != 2
                    && (-1..=1).all(|dy| {
                        (-1..=1).all(|dx| flip_safe >> label(t.classes, t.width, t.height, x + dx, y + dy) & 1 == 1)
                    });
                for (fx, fy) in [(false, false), (true, false), (false, true), (true, true)] {
                    if (fx || fy) && !safe {
                        continue;
                    }
                    let c = Cand { x, y, fx, fy };
                    if !block_in_bounds(t, c, 1) || !block_usable(t, c) {
                        continue;
                    }
                    for k in keys(t.classes, t.width, t.height, x, y, fx, fy) {
                        buckets.entry(k).or_default().push(c);
                    }
                }
            }
        }
        Index { buckets }
    }
}

/// Whether a candidate's block (its cell and the overlap into the next cells
/// in output space) only contains usable template cells.
fn block_usable(t: &Template, c: Cand) -> bool {
    let ex = |c: Cand| -> u8 {
        if c.x < 0 || c.y < 0 || c.x as usize >= t.width || c.y as usize >= t.height {
            return 1;
        }
        t.excluded.get(c.x as usize + c.y as usize * t.width).copied().unwrap_or(0)
    };
    let own = ex(c);
    own != 1
        && (!(c.fx || c.fy) || own != 2)
        && ex(step(c, 1, 0)) != 1
        && ex(step(c, 0, 1)) != 1
        && ex(step(c, 1, 1)) != 1
}

/// A block covers its cell plus `overlap` pixels towards +x/+y in output
/// space, i.e. the next cell in the source (the previous one if flipped).
fn block_in_bounds(t: &Template, c: Cand, ext_cells: i32) -> bool {
    let nx = if c.fx { c.x - ext_cells } else { c.x + ext_cells };
    let ny = if c.fy { c.y - ext_cells } else { c.y + ext_cells };
    let (w, h) = (t.width as i32, t.height as i32);
    nx >= 0 && ny >= 0 && nx < w && ny < h
}

#[inline]
fn src_px(t: &Template, c: Cand, i: usize, j: usize) -> usize {
    let s = t.cell_px as i32;
    let px = if c.fx {
        c.x * s + s - 1 - i as i32
    } else {
        c.x * s + i as i32
    };
    let py = if c.fy {
        c.y * s + s - 1 - j as i32
    } else {
        c.y * s + j as i32
    };
    (px as usize + py as usize * t.width * t.cell_px) * 3
}

/// Successor of a source cell when moving by (dx, dy) in output space.
fn step(c: Cand, dx: i32, dy: i32) -> Cand {
    Cand {
        x: c.x + if c.fx { -dx } else { dx },
        y: c.y + if c.fy { -dy } else { dy },
        ..c
    }
}

/// Render `classes` (`w * h`) with template pixels. `hints` are optional
/// template cell indices per output cell (e.g. the solver's source map);
/// they are tried first. Returns RGB pixels of `w * cell_px` by `h * cell_px`.
pub fn synthesize(t: &Template, classes: &[u8], w: usize, h: usize, hints: Option<&[i32]>, p: &SynthParams) -> Vec<u8> {
    let s = t.cell_px;
    let o = p.overlap.min(s / 2);
    let b = s + o;
    let index = Index::build(t, p.flip_safe);
    let mut rng = Rng::new(p.seed);

    // Output canvas with room for the overlap of the last row/column.
    let (cw, ch) = (w * s + o, h * s + o);
    let mut canvas = vec![0u8; cw * ch * 3];
    let mut chosen: Vec<Option<Cand>> = vec![None; w * h];
    let mut block = vec![0u8; b * b * 3];
    let mut err = vec![0u32; b * b];

    let tw = t.width;
    let valid = |c: Cand| -> bool {
        c.x >= 0
            && c.y >= 0
            && (c.x as usize) < tw
            && (c.y as usize) < t.height
            && block_in_bounds(t, c, 1)
            && block_usable(t, c)
    };

    for y in 0..h {
        for x in 0..w {
            let cell = x + y * w;
            let target = keys(classes, w, h, x as i32, y as i32, false, false);
            let (level, bucket) = target
                .iter()
                .enumerate()
                .find_map(|(l, k)| index.buckets.get(k).filter(|v| !v.is_empty()).map(|v| (l, v)))
                .unwrap_or((2, &EMPTY));
            let matches = |c: Cand| -> bool {
                valid(c) && keys(t.classes, t.width, t.height, c.x, c.y, c.fx, c.fy)[level] == target[level]
            };

            // (candidate, cost multiplier, priority: 2 = solver's source,
            // 1 = continues a neighbour's source, 0 = random)
            let mut cands: Vec<(Cand, f64, u8)> = Vec::with_capacity(p.samples + 3);
            if let Some(hs) = hints {
                let hpos = hs[cell];
                if hpos >= 0 {
                    let c = Cand {
                        x: hpos as i32 % tw as i32,
                        y: hpos as i32 / tw as i32,
                        fx: false,
                        fy: false,
                    };
                    if matches(c) {
                        cands.push((c, 0.6, 2));
                    }
                }
            }
            if x > 0 {
                if let Some(prev) = chosen[cell - 1] {
                    let c = step(prev, 1, 0);
                    if matches(c) {
                        cands.push((c, 0.5, 1));
                    }
                }
            }
            if y > 0 {
                if let Some(prev) = chosen[cell - w] {
                    let c = step(prev, 0, 1);
                    if matches(c) {
                        cands.push((c, 0.5, 1));
                    }
                }
            }
            if bucket.len() <= p.samples {
                cands.extend(bucket.iter().map(|&c| (c, 1.0, 0)));
            } else {
                for _ in 0..p.samples {
                    cands.push((bucket[rng.below(bucket.len())], 1.0, 0));
                }
            }

            let (ox, oy) = (x * s, y * s);
            let has_left = x > 0;
            let has_top = y > 0;
            let mut scored: Vec<(f64, Cand, u8)> = Vec::with_capacity(cands.len());
            for &(c, mult, prio) in &cands {
                let mut cost = 0u64;
                let mut n = 0u64;
                // overlap with the block on the left: columns [0, o) of this block
                // overlap with the block above: rows [0, o)
                for j in (0..b).step_by(2) {
                    for i in (0..b).step_by(2) {
                        let in_left = has_left && i < o;
                        let in_top = has_top && j < o;
                        if !in_left && !in_top {
                            continue;
                        }
                        let si = src_px(t, c, i, j);
                        let di = ((ox + i) + (oy + j) * cw) * 3;
                        for k in 0..3 {
                            let d = t.rgb[si + k] as i32 - canvas[di + k] as i32;
                            cost += (d * d) as u64;
                        }
                        n += 1;
                    }
                }
                let cost = if n == 0 {
                    rng.f64()
                } else {
                    cost as f64 / n as f64 * mult
                };
                scored.push((cost, c, prio));
            }
            let best = scored.iter().map(|s| s.0).fold(f64::MAX, f64::min);
            // Among the candidates that fit about as well as the best, drawings
            // keep continuing a source: with thin overlaps, plain paper or a smooth
            // wash fits "well enough" everywhere and would otherwise win half
            // the draws, breaking forests and ranges into stripes of scraps.
            // Only for drawings: on washes (water, plains) long copied runs
            // show as bands of slightly different tone.
            let drawing = p.flip_safe & (1 << classes[cell]) == 0;
            let tolerance = best * COHERENCE_TOLERANCE + COHERENCE_SLACK;
            let top = if drawing {
                scored.iter().filter(|s| s.0 <= tolerance).map(|s| s.2).max().unwrap_or(0)
            } else {
                0
            };
            let limit = if top > 0 { tolerance } else { best * 1.08 + 1e-9 };
            let near: Vec<Cand> = scored
                .iter()
                .filter(|s| s.0 <= limit && (top == 0 || s.2 == top))
                .map(|s| s.1)
                .collect();
            let Some(&c) = near.get(rng.below(near.len().max(1))) else {
                continue;
            };
            chosen[cell] = Some(c);

            // Copy the block and its error against the canvas.
            for j in 0..b {
                for i in 0..b {
                    let si = src_px(t, c, i, j);
                    let di = ((ox + i) + (oy + j) * cw) * 3;
                    let bi = (i + j * b) * 3;
                    let mut e = 0u32;
                    for k in 0..3 {
                        block[bi + k] = t.rgb[si + k];
                        let d = t.rgb[si + k] as i32 - canvas[di + k] as i32;
                        e += (d * d) as u32;
                    }
                    err[i + j * b] = e;
                }
            }
            // Minimum-error cuts through the overlaps.
            let vcut = if has_left {
                min_cut(&err, b, o, true)
            } else {
                vec![0; b]
            };
            let hcut = if has_top {
                min_cut(&err, b, o, false)
            } else {
                vec![0; b]
            };
            for j in 0..b {
                for i in 0..b {
                    let new_left = !has_left || i >= vcut[j];
                    let new_top = !has_top || j >= hcut[i];
                    if new_left && new_top {
                        let di = ((ox + i) + (oy + j) * cw) * 3;
                        let bi = (i + j * b) * 3;
                        canvas[di..di + 3].copy_from_slice(&block[bi..bi + 3]);
                    }
                }
            }
        }
    }

    // Crop the overlap margin.
    let mut out = vec![0u8; w * s * h * s * 3];
    for row in 0..h * s {
        let src = row * cw * 3;
        out[row * w * s * 3..(row + 1) * w * s * 3].copy_from_slice(&canvas[src..src + w * s * 3]);
    }
    out
}

static EMPTY: Vec<Cand> = Vec::new();

/// A coherent candidate wins if its seam error is at most this factor of
/// the best one's ...
const COHERENCE_TOLERANCE: f64 = 2.0;
/// ... plus this (mean squared RGB difference per overlap pixel, about 6
/// levels per channel): differences that small are invisible.
const COHERENCE_SLACK: f64 = 100.0;

/// Dynamic-programming cut through the overlap strip of a `b x b` error map.
/// Vertical: for each row, the first column that belongs to the new block.
/// Horizontal: for each column, the first row that belongs to the new block.
fn min_cut(err: &[u32], b: usize, o: usize, vertical: bool) -> Vec<usize> {
    if o == 0 {
        return vec![0; b];
    }
    let e = |along: usize, across: usize| -> u64 {
        if vertical {
            err[across + along * b] as u64
        } else {
            err[along + across * b] as u64
        }
    };
    let mut cost = vec![0u64; b * o];
    let mut from = vec![0usize; b * o];
    for a in 0..o {
        cost[a] = e(0, a);
    }
    for l in 1..b {
        for a in 0..o {
            let mut best = (cost[(l - 1) * o + a], a);
            if a > 0 && cost[(l - 1) * o + a - 1] < best.0 {
                best = (cost[(l - 1) * o + a - 1], a - 1);
            }
            if a + 1 < o && cost[(l - 1) * o + a + 1] < best.0 {
                best = (cost[(l - 1) * o + a + 1], a + 1);
            }
            cost[l * o + a] = best.0 + e(l, a);
            from[l * o + a] = best.1;
        }
    }
    let mut cut = vec![0usize; b];
    let mut a = (0..o).min_by_key(|&a| cost[(b - 1) * o + a]).unwrap();
    for l in (0..b).rev() {
        cut[l] = a;
        a = from[l * o + a];
    }
    cut
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Template where every pixel's colour encodes its cell's class, so the
    /// output must reproduce the class map exactly at cell centres.
    #[test]
    fn output_respects_classes() {
        let (tw, th, s) = (24, 16, 6);
        let classes = crate::terrain::sample_map(tw, th, 3);
        let mut rgb = vec![0u8; tw * s * th * s * 3];
        for py in 0..th * s {
            for px in 0..tw * s {
                let c = classes[px / s + py / s * tw];
                rgb[(px + py * tw * s) * 3] = c * 30;
            }
        }
        let t = Template {
            classes: &classes,
            width: tw,
            height: th,
            rgb: &rgb,
            cell_px: s,
            excluded: &[],
        };
        let target = crate::terrain::sample_map(20, 12, 9);
        let p = SynthParams {
            overlap: 2,
            flip_safe: 0b11,
            samples: 16,
            seed: 1,
        };
        let out = synthesize(&t, &target, 20, 12, None, &p);
        let mut wrong = 0;
        for y in 0..12 {
            for x in 0..20 {
                let i = ((x * s + s / 2) + (y * s + s / 2) * 20 * s) * 3;
                if out[i] != target[x + y * 20] * 30 {
                    wrong += 1;
                }
            }
        }
        assert_eq!(wrong, 0);
    }

    #[test]
    fn min_cut_is_connected() {
        let b = 10;
        let err: Vec<u32> = (0..b * b).map(|i| ((i * 7919) % 13) as u32).collect();
        let cut = min_cut(&err, b, 4, true);
        for w in cut.windows(2) {
            assert!((w[0] as i32 - w[1] as i32).abs() <= 1);
        }
    }
}
