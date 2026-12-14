//! Turning a map image into the solver's class grid.
//!
//! The image is split into `cell_px` squares. Per cell we measure how much
//! of it is water-coloured (teal), dark ink and mid-tone hatching, and map
//! that to terrain classes. Tuned on parchment-style maps (light paper,
//! teal water, ink drawings); results can be corrected by hand in the app.
//!
//! The same pass marks cells that must not be used as render sources
//! (lettering, roads, symbols on open land and lettering on water) and cells
//! that contain ink and therefore must never be mirrored.

use crate::terrain::{BEACH, DEEP_WATER, FOREST, GRASS, HILLS, MOUNTAIN, SHALLOW_WATER};

pub struct Analysis {
    pub classes: Vec<u8>,
    /// 0 = usable, 1 = never use as a render source, 2 = never mirror.
    pub excluded: Vec<u8>,
}

#[derive(Clone, Copy, Default)]
struct Cell {
    teal: f64,
    ink: f64,
    mid: f64,
    median: f64,
}

fn luma(r: u8, g: u8, b: u8) -> f64 {
    0.3 * r as f64 + 0.59 * g as f64 + 0.11 * b as f64
}

/// `rgb`: 3 bytes per pixel, `width * cell_px` by `height * cell_px`.
pub fn analyse(rgb: &[u8], width: usize, height: usize, cell_px: usize) -> Analysis {
    let s = cell_px;
    let row = width * s;
    let px = |x: usize, y: usize| -> (u8, u8, u8) {
        let i = (x + y * row) * 3;
        (rgb[i], rgb[i + 1], rgb[i + 2])
    };

    // Per-cell colour statistics.
    let mut cells = vec![Cell::default(); width * height];
    let n = (s * s) as f64;
    for cy in 0..height {
        for cx in 0..width {
            let (mut teal, mut ink, mut mid) = (0u32, 0u32, 0u32);
            let mut hist = [0u32; 256];
            for y in cy * s..(cy + 1) * s {
                for x in cx * s..(cx + 1) * s {
                    let (r, g, b) = px(x, y);
                    let l = luma(r, g, b);
                    let is_teal = b as i32 > r as i32 + 8 && l < 215.0;
                    teal += is_teal as u32;
                    ink += (l < 110.0) as u32;
                    mid += (l >= 110.0 && l < 195.0 && !is_teal) as u32;
                    hist[l as usize] += 1;
                }
            }
            let mut acc = 0;
            let mut median = 0.0;
            for (v, &c) in hist.iter().enumerate() {
                acc += c;
                if acc as f64 >= n / 2.0 {
                    median = v as f64;
                    break;
                }
            }
            cells[cx + cy * width] = Cell {
                teal: teal as f64 / n,
                ink: ink as f64 / n,
                mid: mid as f64 / n,
                median,
            };
        }
    }

    // Classes from the statistics.
    let mut classes: Vec<u8> = cells
        .iter()
        .map(|c| {
            let mut class = GRASS;
            if c.mid > 0.08 && c.ink > 0.06 {
                class = HILLS;
            }
            if c.mid > 0.13 && c.ink > 0.14 {
                class = MOUNTAIN;
            }
            if c.mid > 0.30 && c.ink < 0.30 {
                class = FOREST;
            }
            if c.teal > 0.06 {
                class = SHALLOW_WATER;
            }
            class
        })
        .collect();

    // Open water connected to the image border is sea, the rest are lakes.
    let water: Vec<bool> = cells.iter().map(|c| c.teal > 0.5).collect();
    let mut sea = vec![false; width * height];
    let mut stack: Vec<usize> = (0..width * height)
        .filter(|&i| {
            let (x, y) = (i % width, i / width);
            water[i] && (x == 0 || y == 0 || x == width - 1 || y == height - 1)
        })
        .collect();
    for &i in &stack {
        sea[i] = true;
    }
    while let Some(i) = stack.pop() {
        let (x, y) = (i % width, i / width);
        let mut visit = |j: usize| {
            if water[j] && !sea[j] {
                sea[j] = true;
                stack.push(j);
            }
        };
        if x > 0 {
            visit(i - 1);
        }
        if x + 1 < width {
            visit(i + 1);
        }
        if y > 0 {
            visit(i - width);
        }
        if y + 1 < height {
            visit(i + width);
        }
    }
    for i in 0..width * height {
        if water[i] {
            classes[i] = if sea[i] { DEEP_WATER } else { SHALLOW_WATER };
        }
    }
    let neighbours8 = |i: usize, f: &mut dyn FnMut(usize)| {
        let (x, y) = ((i % width) as isize, (i / width) as isize);
        for dy in -1..=1 {
            for dx in -1..=1 {
                let (nx, ny) = (x + dx, y + dy);
                if (dx != 0 || dy != 0) && nx >= 0 && ny >= 0 && nx < width as isize && ny < height as isize {
                    f(nx as usize + ny as usize * width);
                }
            }
        }
    };
    for i in 0..width * height {
        if classes[i] >= GRASS {
            let mut coast = false;
            neighbours8(i, &mut |j| coast |= sea[j]);
            if coast {
                classes[i] = BEACH;
            }
        }
    }

    // Majority filter over land classes: removes speckles and lowers the
    // number of distinct patterns a lot.
    let mut smooth = classes.clone();
    for i in 0..width * height {
        if classes[i] < BEACH {
            continue;
        }
        let mut votes = [0u32; 8];
        votes[classes[i] as usize] += 1;
        neighbours8(i, &mut |j| {
            if classes[j] >= BEACH {
                votes[classes[j] as usize] += 1;
            }
        });
        // ties go to the lower class, like numpy's argmax
        let mut best = BEACH as usize;
        for c in BEACH as usize..=MOUNTAIN as usize {
            if votes[c] > votes[best] {
                best = c;
            }
        }
        smooth[i] = best as u8;
    }
    let classes = smooth;

    // Local paper/water tone: median of the cell medians around each cell.
    let mut background = vec![0.0; width * height];
    for cy in 0..height {
        for cx in 0..width {
            let mut v: Vec<f64> = Vec::with_capacity(25);
            for dy in -2isize..=2 {
                for dx in -2isize..=2 {
                    let x = (cx as isize + dx).clamp(0, width as isize - 1) as usize;
                    let y = (cy as isize + dy).clamp(0, height as isize - 1) as usize;
                    v.push(cells[x + y * width].median);
                }
            }
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            background[cx + cy * width] = v[12];
        }
    }

    // Ink (much darker than the paper) and light marks (lettering on water).
    let mut ink = vec![0.0; width * height];
    let mut light = vec![0.0; width * height];
    for cy in 0..height {
        for cx in 0..width {
            let bg = background[cx + cy * width];
            let (mut dark, mut bright) = (0u32, 0u32);
            for y in cy * s..(cy + 1) * s {
                for x in cx * s..(cx + 1) * s {
                    let (r, g, b) = px(x, y);
                    let l = luma(r, g, b);
                    dark += (l < bg - 60.0) as u32;
                    bright += (l > bg + 20.0 && b > r) as u32;
                }
            }
            ink[cx + cy * width] = dark as f64 / n;
            light[cx + cy * width] = bright as f64 / n;
        }
    }

    let mut marked = vec![false; width * height];
    for i in 0..width * height {
        marked[i] = (classes[i] == GRASS && ink[i] > 0.01) || (classes[i] == DEEP_WATER && light[i] > 0.02);
    }
    // Lettering spills over cell borders: grow by one cell, but only into
    // open land and sea (coasts and rivers stay usable).
    let mut excluded = vec![0u8; width * height];
    for i in 0..width * height {
        if classes[i] != GRASS && classes[i] != DEEP_WATER {
            continue;
        }
        let mut hit = marked[i];
        neighbours8(i, &mut |j| hit |= marked[j]);
        if hit {
            excluded[i] = 1;
        }
    }
    // Plain cells next to drawings hold the drawings' tails; their 3x3
    // neighbourhood already restricts them to similar places.
    let feature = |c: u8| (FOREST..=MOUNTAIN).contains(&c);
    for cy in 0..height {
        for cx in 0..width {
            let i = cx + cy * width;
            if classes[i] != GRASS || excluded[i] == 0 {
                continue;
            }
            let near = (-2isize..=2).any(|dy| {
                (-2isize..=2).any(|dx| {
                    let (x, y) = (cx as isize + dx, cy as isize + dy);
                    x >= 0
                        && y >= 0
                        && x < width as isize
                        && y < height as isize
                        && feature(classes[x as usize + y as usize * width])
                })
            });
            if near {
                excluded[i] = 0;
            }
        }
    }
    for i in 0..width * height {
        if classes[i] == SHALLOW_WATER && light[i] > 0.03 {
            excluded[i] = 1;
        }
        if excluded[i] == 0 && ink[i] > 0.003 {
            excluded[i] = 2;
        }
    }

    Analysis { classes, excluded }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A synthetic parchment map: sea on the left, land with a mountain
    /// block, a forest block and a lake.
    #[test]
    fn classifies_a_synthetic_map() {
        let (w, h, s) = (30, 20, 8);
        let mut rgb = vec![0u8; w * s * h * s * 3];
        for y in 0..h * s {
            for x in 0..w * s {
                let (cx, cy) = (x / s, y / s);
                let (r, g, b) = if cx < 8 || (18..21).contains(&cx) && (12..15).contains(&cy) {
                    (119, 148, 150) // water
                } else if (12..16).contains(&cx) && (4..8).contains(&cy) {
                    // mountains: ink strokes over hatching
                    if (x + y) % 4 == 0 {
                        (40, 35, 30)
                    } else if (x + 2 * y) % 3 == 0 {
                        (150, 140, 120)
                    } else {
                        (235, 225, 203)
                    }
                } else if (20..26).contains(&cx) && (3..8).contains(&cy) {
                    // forest: mostly mid-tone stipple
                    if (x * 7 + y * 3) % 5 < 3 {
                        (170, 161, 139)
                    } else {
                        (235, 225, 203)
                    }
                } else {
                    (235, 225, 203) // paper
                };
                let i = (x + y * w * s) * 3;
                rgb[i..i + 3].copy_from_slice(&[r, g, b]);
            }
        }
        let a = analyse(&rgb, w, h, s);
        let at = |x: usize, y: usize| a.classes[x + y * w];
        assert_eq!(at(2, 10), DEEP_WATER);
        assert_eq!(at(8, 10), BEACH);
        assert_eq!(at(19, 13), SHALLOW_WATER, "inland water is a lake");
        assert_eq!(at(13, 5), MOUNTAIN);
        assert_eq!(at(22, 5), FOREST);
        assert_eq!(at(14, 15), GRASS);
        assert_eq!(a.excluded[14 + 15 * w], 0);
    }
}
