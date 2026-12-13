//! Terrain classes, the built-in sample map and random land masks.
//!
//! The solver itself is class-agnostic: it only sees small integers. These
//! classes are what the web app paints with and what the built-in sample
//! uses. Phase 3 (template upload) will produce the same kind of class grid
//! from a classified image.

use crate::noise::{fbm, normalize};

pub const DEEP_WATER: u8 = 0;
pub const SHALLOW_WATER: u8 = 1;
pub const BEACH: u8 = 2;
pub const GRASS: u8 = 3;
pub const FOREST: u8 = 4;
pub const HILLS: u8 = 5;
pub const MOUNTAIN: u8 = 6;
pub const NUM_CLASSES: usize = 7;

pub const WATER_MASK: u32 = (1 << DEEP_WATER) | (1 << SHALLOW_WATER);
pub const LAND_MASK: u32 =
    (1 << BEACH) | (1 << GRASS) | (1 << FOREST) | (1 << HILLS) | (1 << MOUNTAIN);

/// A smooth, layered terrain map generated from noise. Elevation bands give
/// it a natural ordering (deep → shallow → beach → land → hills → mountain)
/// which the WFC model then learns as local adjacency rules.
pub fn sample_map(w: usize, h: usize, seed: u32) -> Vec<u8> {
    let scale = 5.0 / w.max(h) as f64;
    let mut elevation = vec![0.0; w * h];
    let mut moisture = vec![0.0; w * h];
    for y in 0..h {
        for x in 0..w {
            let (fx, fy) = (x as f64 * scale, y as f64 * scale);
            elevation[y * w + x] = fbm(fx, fy, seed, 5);
            moisture[y * w + x] = fbm(fx * 1.7 + 31.0, fy * 1.7 + 17.0, seed ^ 0xABCD, 4);
        }
    }
    normalize(&mut elevation);
    normalize(&mut moisture);
    elevation
        .iter()
        .zip(&moisture)
        .map(|(&e, &m)| match e {
            e if e < 0.30 => DEEP_WATER,
            e if e < 0.42 => SHALLOW_WATER,
            e if e < 0.46 => BEACH,
            e if e > 0.82 => MOUNTAIN,
            e if e > 0.70 => HILLS,
            _ if m > 0.55 => FOREST,
            _ => GRASS,
        })
        .collect()
}

/// Random land/water mask (1 = land, 0 = water) with roughly `land_ratio`
/// land. Land is pushed away from the map edges so islands stay closed.
pub fn land_mask(w: usize, h: usize, seed: u32, land_ratio: f64) -> Vec<u8> {
    let scale = 4.0 / w.max(h) as f64;
    let mut e = vec![0.0; w * h];
    for y in 0..h {
        for x in 0..w {
            let n = fbm(x as f64 * scale, y as f64 * scale, seed, 5);
            let dx = (x as f64 + 0.5) / w as f64 * 2.0 - 1.0;
            let dy = (y as f64 + 0.5) / h as f64 * 2.0 - 1.0;
            let d = (dx * dx + dy * dy).sqrt();
            e[y * w + x] = n - 0.55 * d * d;
        }
    }
    let mut sorted = e.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let ratio = land_ratio.clamp(0.0, 1.0);
    let idx = (((1.0 - ratio) * (w * h) as f64) as usize).min(w * h - 1);
    let threshold = sorted[idx];
    let edge = 2usize;
    (0..w * h)
        .map(|i| {
            let (x, y) = (i % w, i / w);
            let border = x < edge || y < edge || x + edge >= w || y + edge >= h;
            (!border && e[i] >= threshold) as u8
        })
        .collect()
}
