//! WFC core for the fantasy map generator.
//!
//! Native Rust API: [`model::Model`] and [`solver::Solver`].
//! The `wasm_bindgen` wrappers below are what the web app uses.

pub mod classify;
pub mod ml;
pub mod model;
pub mod noise;
pub mod regions;
pub mod rng;
pub mod solver;
pub mod synth;
pub mod terrain;

use std::rc::Rc;

use wasm_bindgen::prelude::*;

use model::Model;
use solver::{Params, Solver, Status};

/// Patterns and adjacency rules learned from a sample class grid.

/// Radius (cells) over which the paper tone is evened out when rendering.
const TONE_SIGMA: f64 = 4.0;
#[wasm_bindgen]
pub struct WfcModel {
    inner: Rc<Model>,
}

#[wasm_bindgen]
impl WfcModel {
    #[wasm_bindgen(constructor)]
    pub fn new(
        sample: &[u8],
        width: usize,
        height: usize,
        pattern_size: usize,
        periodic: bool,
        symmetry: usize,
    ) -> Result<WfcModel, JsError> {
        Model::from_sample(sample, width, height, pattern_size, periodic, symmetry)
            .map(|m| WfcModel { inner: Rc::new(m) })
            .map_err(|e| JsError::new(&e))
    }

    #[wasm_bindgen(getter)]
    pub fn pattern_count(&self) -> usize {
        self.inner.p
    }
}

/// One generation run on a `width x height` grid.
#[wasm_bindgen]
pub struct WfcGenerator {
    solver: Solver,
    model: Rc<Model>,
}

#[wasm_bindgen]
impl WfcGenerator {
    #[wasm_bindgen(constructor)]
    pub fn new(
        model: &WfcModel,
        width: usize,
        height: usize,
        seed: u32,
        chunk_max: usize,
        chunk_noise: f64,
        copy_penalty: f64,
    ) -> WfcGenerator {
        let params = Params {
            chunk_max,
            chunk_noise,
            copy_penalty,
            ..Params::default()
        };
        WfcGenerator {
            solver: Solver::new(Rc::clone(&model.inner), width, height, seed as u64, params),
            model: Rc::clone(&model.inner),
        }
    }

    /// Per-cell allowed class bitmask (0 = any class).
    pub fn set_constraints(&mut self, allowed: &[u32]) -> Result<(), JsError> {
        self.solver.set_constraints(allowed).map_err(|e| JsError::new(&e))
    }

    /// Target share per class (negative = not regulated), how strongly to
    /// pull towards it (0 = off) and the block size of regional budgets
    /// (0 = global only). Call before `reset`.
    pub fn set_density(&mut self, targets: &[f64], strength: f64, region_size: usize) {
        self.solver.set_class_targets(targets);
        let p = self.solver.params_mut();
        p.density_strength = strength;
        p.region_size = region_size;
    }

    /// Planned mountain/hill/forest... share per region block and class
    /// (`region_width * region_height * 7`), empty if regions are off.
    pub fn region_plan(&self) -> Vec<f64> {
        self.solver.region_targets().0.to_vec()
    }

    #[wasm_bindgen(getter)]
    pub fn region_width(&self) -> usize {
        self.solver.region_targets().1
    }

    #[wasm_bindgen(getter)]
    pub fn region_height(&self) -> usize {
        self.solver.region_targets().2
    }

    /// Collapsed cells per class.
    pub fn class_counts(&self) -> Vec<u32> {
        self.solver.class_counts().to_vec()
    }

    /// Apply constraints and propagate. Must be called before `run`.
    pub fn reset(&mut self) -> Result<(), JsError> {
        self.solver.reset().map_err(|e| JsError::new(&e))
    }

    /// Run up to `max_steps` observations. Returns 0 = running, 1 = done, 2 = failed.
    pub fn run(&mut self, max_steps: usize) -> u8 {
        status_code(self.solver.run(max_steps))
    }

    /// Re-solve the cells where `mask != 0`, keeping the rest.
    pub fn regenerate(&mut self, mask: &[u8]) -> u8 {
        self.solver.regenerate(mask);
        status_code(self.solver.status())
    }

    /// Class per cell; `128 + class` = open but certain, 255 = open.
    pub fn classes(&self) -> Vec<u8> {
        self.solver.classes()
    }

    /// Chunk id per cell (0 = none).
    pub fn chunks(&self) -> Vec<u32> {
        self.solver.chunks().to_vec()
    }

    /// Sample position per cell (index into the template grid of valid
    /// window origins, `x + y * (template_width - N + 1)`), -1 if open.
    pub fn sources(&self) -> Vec<i32> {
        self.solver.source_map()
    }

    /// Like `sources`, but as template cell indices `x + y * template_width`
    /// (the cell each output cell was copied from), for `WfcTemplate::render`.
    pub fn template_sources(&self, template_width: usize) -> Vec<i32> {
        let sw = self.model.src_w;
        self.solver
            .source_map()
            .into_iter()
            .map(|p| {
                if p < 0 {
                    -1
                } else {
                    (p as usize % sw + (p as usize / sw) * template_width) as i32
                }
            })
            .collect()
    }

    /// [steps, backtracks, resets, chunks, chunk_cells, single_cells, relaxed, undecided]
    pub fn stats(&self) -> Vec<u32> {
        let s = &self.solver.stats;
        vec![
            s.steps,
            s.backtracks,
            s.resets,
            s.chunks,
            s.chunk_cells,
            s.single_cells,
            s.relaxed,
            self.solver.undecided() as u32,
        ]
    }
}

fn status_code(s: Status) -> u8 {
    match s {
        Status::Running => 0,
        Status::Done => 1,
        Status::Failed => 2,
    }
}

/// A template map image: its class grid (from `classify`, editable) and
/// pixels, used to learn rules and to render results in its art style.
#[wasm_bindgen]
pub struct WfcTemplate {
    width: usize,
    height: usize,
    cell_px: usize,
    rgb: Vec<u8>,
    classes: Vec<u8>,
    excluded: Vec<u8>,
}

#[wasm_bindgen]
impl WfcTemplate {
    /// `rgba`: `width * cell_px` by `height * cell_px` pixels (canvas
    /// ImageData). Classifies the image right away.
    #[wasm_bindgen(constructor)]
    pub fn new(rgba: &[u8], width: usize, height: usize, cell_px: usize) -> Result<WfcTemplate, JsError> {
        let px = width * cell_px * height * cell_px;
        if width == 0 || height == 0 || cell_px == 0 || rgba.len() != px * 4 {
            return Err(JsError::new("template size does not match the pixel data"));
        }
        let mut rgb = Vec::with_capacity(px * 3);
        for c in rgba.chunks_exact(4) {
            rgb.extend_from_slice(&c[..3]);
        }
        let a = classify::analyse(&rgb, width, height, cell_px);
        Ok(WfcTemplate {
            width,
            height,
            cell_px,
            rgb,
            classes: a.classes,
            excluded: a.excluded,
        })
    }

    #[wasm_bindgen(getter)]
    pub fn width(&self) -> usize {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> usize {
        self.height
    }

    #[wasm_bindgen(getter)]
    pub fn cell_px(&self) -> usize {
        self.cell_px
    }

    pub fn classes(&self) -> Vec<u8> {
        self.classes.clone()
    }

    /// 0 = usable, 1 = never used for rendering (lettering), 2 = never mirrored.
    pub fn excluded(&self) -> Vec<u8> {
        self.excluded.clone()
    }

    pub fn set_classes(&mut self, classes: &[u8]) -> Result<(), JsError> {
        if classes.len() != self.width * self.height || classes.iter().any(|&c| c as usize >= terrain::NUM_CLASSES) {
            return Err(JsError::new("invalid class grid"));
        }
        self.classes = classes.to_vec();
        Ok(())
    }

    pub fn set_excluded(&mut self, excluded: &[u8]) -> Result<(), JsError> {
        if excluded.len() != self.width * self.height {
            return Err(JsError::new("invalid exclusion grid"));
        }
        self.excluded = excluded.to_vec();
        Ok(())
    }

    /// Render a class grid in the template's style. `hints`: template cell
    /// per output cell (`WfcGenerator::template_sources`) or empty. `tone`
    /// (0..1): how strongly the paper tone is evened out between blocks.
    /// Returns RGBA pixels of `w * cell_px` by `h * cell_px`.
    pub fn render(
        &self,
        classes: &[u8],
        w: usize,
        h: usize,
        hints: &[i32],
        overlap: usize,
        seed: u32,
        tone: f64,
    ) -> Result<Vec<u8>, JsError> {
        if classes.len() != w * h || (!hints.is_empty() && hints.len() != w * h) {
            return Err(JsError::new("render size mismatch"));
        }
        let t = synth::Template {
            classes: &self.classes,
            width: self.width,
            height: self.height,
            rgb: &self.rgb,
            cell_px: self.cell_px,
            excluded: &self.excluded,
        };
        let p = synth::SynthParams {
            overlap,
            flip_safe: (1 << terrain::DEEP_WATER)
                | (1 << terrain::SHALLOW_WATER)
                | (1 << terrain::BEACH)
                | (1 << terrain::GRASS),
            samples: 48,
            seed: seed as u64,
        };
        let mut rgb = synth::synthesize(&t, classes, w, h, (!hints.is_empty()).then_some(hints), &p);
        synth::balance_tone(&mut rgb, classes, w, h, self.cell_px, tone, TONE_SIGMA);
        let mut out = Vec::with_capacity(rgb.len() / 3 * 4);
        for c in rgb.chunks_exact(3) {
            out.extend_from_slice(&[c[0], c[1], c[2], 255]);
        }
        Ok(out)
    }
}

/// Spherical k-means over `n` feature rows of length `d`; cluster per row.
#[wasm_bindgen]
pub fn kmeans(data: &[f32], n: usize, d: usize, k: usize, seed: u32) -> Vec<u32> {
    ml::kmeans(data, n, d, k, 40, seed as u64)
}

/// How unusual each feature row is (distance to the nearest of `k` fine clusters).
#[wasm_bindgen]
pub fn atypicality(data: &[f32], n: usize, d: usize, k: usize, seed: u32) -> Vec<f32> {
    ml::atypicality(data, n, d, k, seed as u64)
}

/// Train a linear classifier on the rows with `labels >= 0` (weighted) and
/// predict a class for every row.
#[wasm_bindgen]
pub fn train_classifier(
    data: &[f32],
    n: usize,
    d: usize,
    labels: &[i32],
    weights: &[f32],
    classes: usize,
    seed: u32,
) -> Vec<u8> {
    ml::train_and_predict(data, n, d, labels, weights, classes, seed as u64)
}

/// Built-in noise sample map (class grid).
#[wasm_bindgen]
pub fn sample_map(width: usize, height: usize, seed: u32) -> Vec<u8> {
    terrain::sample_map(width, height, seed)
}

/// Random land mask: 1 = land, 0 = water.
#[wasm_bindgen]
pub fn land_mask(width: usize, height: usize, seed: u32, land_ratio: f64) -> Vec<u8> {
    terrain::land_mask(width, height, seed, land_ratio)
}
