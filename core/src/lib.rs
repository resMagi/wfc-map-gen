//! WFC core for the fantasy map generator.
//!
//! Native Rust API: [`model::Model`] and [`solver::Solver`].
//! The `wasm_bindgen` wrappers below are what the web app uses.

pub mod model;
pub mod noise;
pub mod rng;
pub mod solver;
pub mod synth;
pub mod terrain;

use std::rc::Rc;

use wasm_bindgen::prelude::*;

use model::Model;
use solver::{Params, Solver, Status};

/// Patterns and adjacency rules learned from a sample class grid.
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
        let params = Params { chunk_max, chunk_noise, copy_penalty, ..Params::default() };
        WfcGenerator {
            solver: Solver::new(Rc::clone(&model.inner), width, height, seed as u64, params),
        }
    }

    /// Per-cell allowed class bitmask (0 = any class).
    pub fn set_constraints(&mut self, allowed: &[u32]) -> Result<(), JsError> {
        self.solver.set_constraints(allowed).map_err(|e| JsError::new(&e))
    }

    /// Target share per class (negative = not regulated) and how strongly
    /// to pull towards it (0 = off). Call before `reset`.
    pub fn set_density(&mut self, targets: &[f64], strength: f64) {
        self.solver.set_class_targets(targets);
        self.solver.params_mut().density_strength = strength;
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
