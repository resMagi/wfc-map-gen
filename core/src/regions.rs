//! Regional density budgets.
//!
//! A global share ("6 % mountains") says nothing about *where* terrain goes,
//! and a WFC with a global pull scatters it as small specks. Real maps
//! concentrate it: most areas have no mountains at all, a few are mostly
//! mountains, and those few line up into ranges.
//!
//! [`plan`] splits the output into square blocks and gives every block its
//! own target shares:
//! - *how much*: by quantile mapping against the template's own blocks, so
//!   the output has the same mix of empty and dense areas as the template;
//! - *where*: by a smooth noise field per class. Mountains and hills share
//!   a ridged field whose high values lie along lines, which turns dense
//!   blocks into ranges; other classes use plain fractal noise (patches).

use crate::noise::{fbm, normalize};
use crate::terrain::{HILLS, MOUNTAIN};

/// Highest share of one class planned for a block.
const MAX_BLOCK_SHARE: f64 = 0.95;

/// Shape of the field that decides where a class is concentrated.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Field {
    Ridges,
    Patches(u32),
}

fn field_for(class: usize) -> Field {
    if class == MOUNTAIN as usize || class == HILLS as usize {
        Field::Ridges
    } else {
        Field::Patches(class as u32)
    }
}

/// Per-block regulated share vectors of the template (blocks that are at
/// least half regulated), with their weights.
fn template_blocks(template: &[u8], tw: usize, th: usize, block: usize, regulated: &[bool]) -> Vec<(f64, Vec<f64>)> {
    let nc = regulated.len();
    let mut out = Vec::new();
    for by in 0..th.div_ceil(block) {
        for bx in 0..tw.div_ceil(block) {
            let mut counts = vec![0.0; nc];
            let mut cells = 0.0;
            for y in by * block..((by + 1) * block).min(th) {
                for x in bx * block..((bx + 1) * block).min(tw) {
                    cells += 1.0;
                    let c = template[x + y * tw] as usize;
                    if c < nc && regulated[c] {
                        counts[c] += 1.0;
                    }
                }
            }
            let total: f64 = counts.iter().sum();
            if total >= 0.5 * cells && total > 0.0 {
                counts.iter_mut().for_each(|v| *v /= total);
                out.push((total, counts));
            }
        }
    }
    out
}

/// Value at cumulative weight fraction `q` of `sorted` (descending values
/// with weights).
fn quantile(sorted: &[(f64, f64)], total: f64, q: f64) -> f64 {
    let mut acc = 0.0;
    for &(v, w) in sorted {
        acc += w;
        if acc >= q * total {
            return v;
        }
    }
    sorted.last().map_or(0.0, |s| s.0)
}

fn noise_field(field: Field, bw: usize, bh: usize, seed: u32) -> Vec<f64> {
    // About two features across the map, independent of its block count.
    let freq = 2.2 / bw.max(bh) as f64;
    let mut v: Vec<f64> = (0..bw * bh)
        .map(|i| {
            let (x, y) = ((i % bw) as f64 + 0.5, (i / bw) as f64 + 0.5);
            match field {
                Field::Ridges => fbm(x * freq, y * freq, seed ^ 0x5eed_0001, 3),
                Field::Patches(c) => fbm(x * freq * 1.3, y * freq * 1.3, seed ^ (0x0bad_0000 + c * 7919), 3),
            }
        })
        .collect();
    normalize(&mut v);
    if field == Field::Ridges {
        // High along the mid contour of the noise: long, thin lines.
        v.iter_mut().for_each(|x| *x = (1.0 - (2.0 * *x - 1.0).abs()).powi(2));
    }
    v
}

/// Target shares per output block, `bw * bh * num_classes` (block-major),
/// -1 for unregulated classes. `weight[b * num_classes + c]`: cells of
/// block `b` that can still become class `c` (a class is only planned
/// where it is possible: no mountains in the sea). `targets`: global target
/// per class (< 0 = unregulated), as given to the solver; the blocks'
/// weighted average matches them.
pub fn plan(
    template: &[u8],
    tw: usize,
    th: usize,
    block: usize,
    bw: usize,
    bh: usize,
    weight: &[f64],
    targets: &[f64],
    seed: u32,
) -> Vec<f64> {
    let nc = targets.len();
    let regulated: Vec<bool> = targets.iter().map(|&t| t >= 0.0).collect();
    let mut out = vec![-1.0; bw * bh * nc];
    // Cells per block that can hold any regulated class.
    let block_weight: Vec<f64> = (0..bw * bh)
        .map(|b| {
            (0..nc)
                .filter(|&c| regulated[c])
                .map(|c| weight[b * nc + c])
                .fold(0.0, f64::max)
        })
        .collect();
    let total_weight: f64 = block_weight.iter().sum();
    let tpl = template_blocks(template, tw, th, block, &regulated);
    if total_weight <= 0.0 || tpl.is_empty() {
        for b in 0..bw * bh {
            out[b * nc..(b + 1) * nc].copy_from_slice(targets);
        }
        return out;
    }
    let tpl_weight: f64 = tpl.iter().map(|t| t.0).sum();

    // The most common class fills whatever the others leave.
    let filler = (0..nc)
        .filter(|&c| regulated[c])
        .max_by(|&a, &b| targets[a].partial_cmp(&targets[b]).unwrap())
        .unwrap();

    let mut share = vec![0.0; bw * bh * nc];
    for c in (0..nc).filter(|&c| regulated[c] && c != filler) {
        let field = noise_field(field_for(c), bw, bh, seed);
        let wc = |b: usize| weight[b * nc + c];
        let class_weight: f64 = (0..bw * bh).map(wc).sum();
        if class_weight <= 0.0 {
            continue;
        }
        // Output blocks from the highest field value down.
        let mut order: Vec<usize> = (0..bw * bh).filter(|&b| wc(b) > 0.0).collect();
        order.sort_by(|&a, &b| field[b].partial_cmp(&field[a]).unwrap());
        // Template block shares of this class, densest first.
        let mut values: Vec<(f64, f64)> = tpl.iter().map(|(w, s)| (s[c], *w)).collect();
        values.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
        let mut acc = 0.0;
        let mut sum = 0.0;
        for &b in &order {
            let q = (acc + wc(b) / 2.0) / class_weight;
            acc += wc(b);
            // Only the part of the block that can take the class counts.
            let v = quantile(&values, tpl_weight, q) * wc(b) / block_weight[b];
            share[b * nc + c] = v;
            sum += v * block_weight[b];
        }
        // Match the global target (it may differ from the template). Blocks
        // are capped, so find the scale by bisection rather than one ratio.
        if sum > 0.0 {
            let want = targets[c] * total_weight;
            let mass = |k: f64| -> f64 {
                order
                    .iter()
                    .map(|&b| (share[b * nc + c] * k).min(MAX_BLOCK_SHARE) * block_weight[b])
                    .sum()
            };
            let (mut lo, mut hi) = (0.0, want / sum);
            while mass(hi) < want && hi < 1e6 {
                hi *= 2.0;
            }
            for _ in 0..50 {
                let mid = (lo + hi) / 2.0;
                if mass(mid) < want {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            let k = hi;
            // If even full dense blocks cannot hold the target (few dense
            // template blocks, little room), spread the rest evenly.
            let with = |a: f64| -> f64 {
                order
                    .iter()
                    .map(|&b| (share[b * nc + c] * k + a).min(MAX_BLOCK_SHARE) * block_weight[b])
                    .sum()
            };
            let (mut lo, mut hi) = (0.0, if with(0.0) < want { MAX_BLOCK_SHARE } else { 0.0 });
            for _ in 0..50 {
                let mid = (lo + hi) / 2.0;
                if with(mid) < want {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            for &b in &order {
                share[b * nc + c] = (share[b * nc + c] * k + hi).min(MAX_BLOCK_SHARE);
            }
        }
    }
    for b in 0..bw * bh {
        let row = &mut out[b * nc..(b + 1) * nc];
        if block_weight[b] <= 0.0 {
            row.copy_from_slice(targets);
            continue;
        }
        let others: f64 = (0..nc)
            .filter(|&c| regulated[c] && c != filler)
            .map(|c| share[b * nc + c])
            .sum();
        let scale = if others > 1.0 { 1.0 / others } else { 1.0 };
        for c in 0..nc {
            if !regulated[c] {
                continue;
            }
            row[c] = if c == filler {
                (1.0 - others).max(0.0)
            } else {
                share[b * nc + c] * scale
            };
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terrain::{FOREST, GRASS, NUM_CLASSES};

    /// Template: plains with one dense mountain band.
    fn template() -> (Vec<u8>, usize, usize) {
        let (w, h) = (64, 64);
        let t = (0..w * h)
            .map(|i| {
                let (x, y) = (i % w, i / w);
                if (20..28).contains(&y) {
                    MOUNTAIN
                } else if x < 8 && y < 16 {
                    FOREST
                } else {
                    GRASS
                }
            })
            .collect();
        (t, w, h)
    }

    fn targets() -> Vec<f64> {
        let mut t = vec![-1.0; NUM_CLASSES];
        t[GRASS as usize] = 0.8;
        t[FOREST as usize] = 0.05;
        t[MOUNTAIN as usize] = 0.15;
        t
    }

    #[test]
    fn blocks_keep_the_global_mix_but_concentrate_it() {
        let (tpl, tw, th) = template();
        let (bw, bh) = (20, 12);
        let weight = vec![64.0; bw * bh * NUM_CLASSES];
        let t = targets();
        let p = plan(&tpl, tw, th, 8, bw, bh, &weight, &t, 3);
        let nc = NUM_CLASSES;
        let m = MOUNTAIN as usize;
        let mean = (0..bw * bh).map(|b| p[b * nc + m]).sum::<f64>() / (bw * bh) as f64;
        assert!((mean - 0.15).abs() < 0.02, "mean mountain share {mean}");
        // concentrated: most blocks have (almost) none, some are dense
        let empty = (0..bw * bh).filter(|&b| p[b * nc + m] < 0.02).count();
        let dense = (0..bw * bh).filter(|&b| p[b * nc + m] > 0.5).count();
        assert!(empty > bw * bh / 2, "{empty} empty blocks");
        assert!(dense > 0, "no dense blocks");
        for b in 0..bw * bh {
            let row = &p[b * nc..(b + 1) * nc];
            let s: f64 = row.iter().filter(|&&v| v >= 0.0).sum();
            assert!((s - 1.0).abs() < 1e-9, "block {b} sums to {s}");
            assert_eq!(row[0], -1.0);
        }
    }

    #[test]
    fn classes_are_only_planned_where_possible() {
        let (tpl, tw, th) = template();
        let (bw, bh) = (10, 10);
        let nc = NUM_CLASSES;
        // left half of the blocks cannot hold mountains
        let mut weight = vec![64.0; bw * bh * nc];
        for b in 0..bw * bh {
            if b % bw < 5 {
                weight[b * nc + MOUNTAIN as usize] = 0.0;
            }
        }
        let p = plan(&tpl, tw, th, 8, bw, bh, &weight, &targets(), 4);
        let m = MOUNTAIN as usize;
        assert!((0..bw * bh).filter(|b| b % bw < 5).all(|b| p[b * nc + m] == 0.0));
        let mean = (0..bw * bh).map(|b| p[b * nc + m]).sum::<f64>() / (bw * bh) as f64;
        assert!((mean - 0.15).abs() < 0.02, "global share kept: {mean}");
    }

    #[test]
    fn dense_mountain_blocks_form_lines() {
        let (tpl, tw, th) = template();
        let (bw, bh) = (24, 24);
        let p = plan(
            &tpl,
            tw,
            th,
            8,
            bw,
            bh,
            &vec![64.0; bw * bh * NUM_CLASSES],
            &targets(),
            9,
        );
        let dense: Vec<bool> = (0..bw * bh)
            .map(|b| p[b * NUM_CLASSES + MOUNTAIN as usize] > 0.3)
            .collect();
        // Most dense blocks have a dense neighbour: ranges, not specks.
        let n = dense.iter().filter(|&&d| d).count();
        let connected = (0..bw * bh)
            .filter(|&b| dense[b])
            .filter(|&b| {
                let (x, y) = (b % bw, b / bw);
                [
                    (0i32, 1i32),
                    (1, 0),
                    (0, -1),
                    (-1, 0),
                    (1, 1),
                    (-1, -1),
                    (1, -1),
                    (-1, 1),
                ]
                .iter()
                .any(|&(dx, dy)| {
                    let (nx, ny) = (x as i32 + dx, y as i32 + dy);
                    nx >= 0
                        && ny >= 0
                        && (nx as usize) < bw
                        && (ny as usize) < bh
                        && dense[nx as usize + ny as usize * bw]
                })
            })
            .count();
        assert!(
            n > 3 && connected * 10 >= n * 8,
            "{connected}/{n} dense blocks connected"
        );
    }
}
