//! The WFC solver.
//!
//! * Wave: one pattern bitset per output cell.
//! * Propagation: arc consistency with bitsets (support of a cell in a
//!   direction = OR of the adjacency rows of its patterns). Supports of large
//!   domains are cached by content, because during setup thousands of cells
//!   share the same domain (e.g. "any land pattern").
//! * Observation: the cell with the lowest Shannon entropy is collapsed,
//!   either alone or as part of a *chunk*: a rectangle copied in one go from
//!   the sample. Chunk sizes are random between 1 and `chunk_max` cells per
//!   side, controlled by `chunk_noise`. A chunk that does not fit is shrunk
//!   until it does, down to a single cell.
//! * Contradictions: chronological backtracking over a trail of domain
//!   changes; if that does not make progress, a square region around the
//!   contradiction is reset to its initial domains and re-solved
//!   ("modifying in blocks"). The same mechanism powers `regenerate`, the
//!   basis of the magic brush.

use std::collections::HashMap;
use std::rc::Rc;

use crate::model::{Model, DX, DY, OPPOSITE};
use crate::regions;
use crate::rng::Rng;

#[derive(Clone, Debug)]
pub struct Params {
    /// Largest chunk edge in cells. 1 disables chunk collapse.
    pub chunk_max: usize,
    /// 0 = chunks always try `chunk_max`, 1 = edge sizes uniform in 1..=max.
    pub chunk_noise: f64,
    /// How strongly to avoid reusing the same area of the sample.
    pub copy_penalty: f64,
    /// Backtracks without progress before a local reset.
    pub max_backtracks: usize,
    /// Half-size of the square reset around a contradiction.
    pub reset_radius: usize,
    /// Local resets before the run is declared failed.
    pub max_resets: usize,
    /// How strongly class shares are pulled towards `Solver::set_class_targets`
    /// (0 = off, 1 = proportional, higher = stricter).
    pub density_strength: f64,
    /// Edge of the blocks with their own density targets (regional
    /// budgets, see `regions`); 0 = one global target only.
    pub region_size: usize,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            chunk_max: 6,
            chunk_noise: 0.6,
            copy_penalty: 1.0,
            max_backtracks: 40,
            reset_radius: 4,
            max_resets: 400,
            density_strength: 0.0,
            region_size: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Running,
    Done,
    Failed,
}

#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub steps: u32,
    pub backtracks: u32,
    pub resets: u32,
    pub chunks: u32,
    pub chunk_cells: u32,
    pub single_cells: u32,
    /// Chunk placements rolled back because propagation failed.
    pub chunk_fails: u32,
    /// Chunks planted away from the frontier by the density control.
    pub seeds: u32,
    /// Constraint cells that had to be relaxed because they were unsatisfiable.
    pub relaxed: u32,
}

#[derive(Clone, Copy, Debug)]
struct Rect {
    x: usize,
    y: usize,
    w: usize,
    h: usize,
}

#[derive(Clone, Copy, Debug)]
struct Decision {
    /// Trail length before this decision.
    mark: usize,
    cell: usize,
    pattern: usize,
    chunk: Option<Rect>,
}

const CACHE_MIN_COUNT: u32 = 48;
const CACHE_MAX_ENTRIES: usize = 512;
const MAX_DECISIONS: usize = 400;
const CHUNK_TRIES: usize = 400;
/// Bounds of the density multipliers.
const MULT_MIN: f64 = 0.02;
const MULT_MAX: f64 = 50.0;
/// How much worse than the best candidate's ring fit a chunk may be and
/// still be chosen for its density gain.
const FIT_TOLERANCE: f64 = 0.1;
/// Largest share of the ring around a chunk whose source pattern may be
/// ruled out there (see `ring_misfit`).
const MAX_RING_MISFIT: f64 = 0.1;
/// Edge of the chunks planted in untouched territory. A planted chunk has no
/// generated surroundings to fit, so a large one would stay a rectangle; a
/// small one is only a nucleus, and its outline grows from the patterns and
/// from chunks that have to fit around it.
const SEED_EDGE: usize = 2;
/// Weight of the density pull in the chunk score (see `find_source`).
const GAIN_WEIGHT: f64 = 1.5;
const CHUNK_CANDIDATES: usize = 12;

pub struct Solver {
    m: Rc<Model>,
    pub w: usize,
    pub h: usize,
    wl: usize,
    params: Params,
    rng: Rng,

    wave: Vec<u64>,
    base: Vec<u64>,
    count: Vec<u32>,
    entropy: Vec<f64>,
    undecided: usize,
    allowed: Vec<u32>,

    trail_cells: Vec<u32>,
    trail_words: Vec<u64>,
    decisions: Vec<Decision>,

    queue: Vec<u32>,
    in_queue: Vec<bool>,
    /// Domain of each cell when it was last propagated. The difference to
    /// the current domain is what was removed since, which is usually far
    /// less than what is left.
    last_prop: Vec<u64>,
    /// Cell must be propagated from its whole domain (its domain grew).
    full: Vec<bool>,
    removed: Vec<u64>,
    lost: Vec<u64>,
    contradiction: Option<usize>,

    sup: Vec<u64>,
    sup_cache: HashMap<u64, (Vec<u64>, Vec<u64>)>,
    candidates: Vec<u32>,

    usage: Vec<u32>,
    chunk_of: Vec<u32>,
    next_chunk: u32,
    /// Per chunk id - 1: (rect x, rect y, source x, source y).
    chunk_src: Vec<(usize, usize, usize, usize)>,

    /// Class of each collapsed cell (255 = open) and totals per class.
    cell_class: Vec<u8>,
    class_count: Vec<u32>,
    /// Target share per class among regulated classes (< 0 = not regulated).
    targets: Vec<f64>,
    /// Estimated number of cells that will end up in a regulated class.
    regulated_total: f64,
    /// Current per-class weight multipliers from the density control.
    density: Vec<f64>,
    /// Regional budgets (empty when off): blocks of `params.region_size`,
    /// `rbw x rbh` of them; per block and class: target share, collapsed
    /// cells, multiplier; per block: cells that can be regulated.
    rbw: usize,
    rbh: usize,
    region_targets: Vec<f64>,
    region_count: Vec<u32>,
    region_mult: Vec<f64>,
    region_total: Vec<f64>,
    region_dirty: Vec<bool>,

    best_progress: usize,
    bt_since_progress: usize,
    status: Status,
    pub stats: Stats,
}

impl Solver {
    pub fn new(model: Rc<Model>, w: usize, h: usize, seed: u64, params: Params) -> Solver {
        let wl = model.wl;
        let cells = w * h;
        let usage = vec![0; model.src_w * model.src_h];
        Solver {
            w,
            h,
            wl,
            params,
            rng: Rng::new(seed),
            wave: vec![0; cells * wl],
            base: vec![0; cells * wl],
            count: vec![0; cells],
            entropy: vec![0.0; cells],
            undecided: cells,
            allowed: vec![0; cells],
            trail_cells: Vec::new(),
            trail_words: Vec::new(),
            decisions: Vec::new(),
            queue: Vec::new(),
            in_queue: vec![false; cells],
            last_prop: vec![0; cells * wl],
            full: vec![false; cells],
            removed: vec![0; wl],
            lost: vec![0; wl],
            contradiction: None,
            sup: vec![0; 4 * wl],
            sup_cache: HashMap::new(),
            candidates: Vec::new(),
            usage,
            chunk_of: vec![0; cells],
            next_chunk: 1,
            chunk_src: Vec::new(),
            cell_class: vec![255; cells],
            class_count: vec![0; model.num_classes],
            targets: vec![-1.0; model.num_classes],
            regulated_total: 0.0,
            density: vec![1.0; model.num_classes],
            rbw: 0,
            rbh: 0,
            region_targets: Vec::new(),
            region_count: Vec::new(),
            region_mult: Vec::new(),
            region_total: Vec::new(),
            region_dirty: Vec::new(),
            best_progress: 0,
            bt_since_progress: 0,
            status: Status::Failed,
            stats: Stats::default(),
            m: model,
        }
    }

    pub fn status(&self) -> Status {
        self.status
    }

    pub fn undecided(&self) -> usize {
        self.undecided
    }

    pub fn params_mut(&mut self) -> &mut Params {
        &mut self.params
    }

    /// Per-cell allowed class bitmask (bit `c` = class `c` allowed, 0 = any).
    pub fn set_constraints(&mut self, allowed: &[u32]) -> Result<(), String> {
        if allowed.len() != self.w * self.h {
            return Err(format!(
                "constraints have {} cells, expected {}",
                allowed.len(),
                self.w * self.h
            ));
        }
        self.allowed.copy_from_slice(allowed);
        Ok(())
    }

    /// Target share per class (index = class). Negative entries are not
    /// regulated; the others are normalised to sum to 1 and compared against
    /// the cells that end up in any regulated class. Typically: the land
    /// class shares of the template, so land painted by the user gets the
    /// same mix of plains, forest and mountains.
    pub fn set_class_targets(&mut self, targets: &[f64]) {
        let n = self.m.num_classes;
        let mut t: Vec<f64> = (0..n).map(|c| targets.get(c).copied().unwrap_or(-1.0)).collect();
        let sum: f64 = t.iter().filter(|&&v| v >= 0.0).sum();
        if sum > 0.0 {
            t.iter_mut().filter(|v| **v >= 0.0).for_each(|v| *v /= sum);
        }
        self.targets = t;
    }

    /// Collapsed cells per class.
    pub fn class_counts(&self) -> &[u32] {
        &self.class_count
    }

    fn regulated_mask(&self) -> u32 {
        self.targets
            .iter()
            .enumerate()
            .filter(|(_, &t)| t >= 0.0)
            .fold(0, |m, (c, _)| m | 1 << c)
    }

    /// Per-class multipliers: target share divided by the share placed so
    /// far. The placed share is smoothed with a prior of `target` over a few
    /// percent of the area, so the pull starts after the first chunks (not
    /// only once a class lags far behind, which would cram it into the last
    /// open cells) and keeps acting while a class stays below its target.
    fn update_density(&mut self) {
        self.density.iter_mut().for_each(|d| *d = 1.0);
        let strength = self.params.density_strength;
        let mask = self.regulated_mask();
        if strength <= 0.0 || mask == 0 || self.regulated_total <= 0.0 {
            return;
        }
        let placed: f64 = (0..self.m.num_classes)
            .filter(|c| mask >> c & 1 == 1)
            .map(|c| self.class_count[c] as f64)
            .sum();
        let prior = (0.03 * self.regulated_total).max(20.0);
        for c in 0..self.m.num_classes {
            if mask >> c & 1 == 0 {
                continue;
            }
            let t = self.targets[c];
            let share = (self.class_count[c] as f64 + t * prior) / (placed + prior);
            let ratio = if t > 0.0 { t / share.max(1e-6) } else { 0.0 };
            self.density[c] = ratio.powf(strength).clamp(MULT_MIN, MULT_MAX);
        }
        self.update_regions(mask, strength);
    }

    /// Same feedback per block, for the blocks whose counts changed.
    fn update_regions(&mut self, mask: u32, strength: f64) {
        let nc = self.m.num_classes;
        for b in 0..self.region_dirty.len() {
            if !self.region_dirty[b] {
                continue;
            }
            self.region_dirty[b] = false;
            let total = self.region_total[b];
            let placed: f64 = (0..nc)
                .filter(|c| mask >> c & 1 == 1)
                .map(|c| self.region_count[b * nc + c] as f64)
                .sum();
            // A block is small: let its own counts dominate only once a fair
            // part of it is decided.
            let prior = (0.25 * total).max(4.0);
            for c in 0..nc {
                let i = b * nc + c;
                if mask >> c & 1 == 0 || total <= 0.0 {
                    self.region_mult[i] = 1.0;
                    continue;
                }
                let t = self.region_targets[i].max(0.0);
                let share = (self.region_count[i] as f64 + t * prior) / (placed + prior);
                let ratio = if t > 0.0 { t / share.max(1e-6) } else { 0.0 };
                self.region_mult[i] = ratio.powf(strength).clamp(MULT_MIN, MULT_MAX);
            }
        }
    }

    /// Density multiplier for `class` at `cell`: the global one, times the
    /// regional one interpolated between block centres (no hard block
    /// edges in the result).
    fn mult(&self, cell: usize, class: usize) -> f64 {
        if self.region_mult.is_empty() {
            return self.density[class];
        }
        let nc = self.m.num_classes;
        let bs = self.params.region_size as f64;
        let fx = (((cell % self.w) as f64 + 0.5) / bs - 0.5).clamp(0.0, (self.rbw - 1) as f64);
        let fy = (((cell / self.w) as f64 + 0.5) / bs - 0.5).clamp(0.0, (self.rbh - 1) as f64);
        let (x0, y0) = (fx as usize, fy as usize);
        let (x1, y1) = ((x0 + 1).min(self.rbw - 1), (y0 + 1).min(self.rbh - 1));
        let (tx, ty) = (fx - x0 as f64, fy - y0 as f64);
        // The regional budgets add up to the global ones, but blocks that
        // cannot reach theirs (no fitting pieces nearby) leave a deficit. The
        // global pull makes it up, but only in blocks planned for the class
        // (scaled by how dense they are planned), so it cannot undo the plan.
        let global = self.density[class].ln();
        let tc = self.targets[class];
        let at = |x: usize, y: usize| {
            let i = (x + y * self.rbw) * nc + class;
            let planned = if tc > 0.0 {
                (self.region_targets[i] / tc).clamp(0.0, 1.0)
            } else {
                1.0
            };
            self.region_mult[i].ln() + global * planned
        };
        let top = at(x0, y0) * (1.0 - tx) + at(x1, y0) * tx;
        let bottom = at(x0, y1) * (1.0 - tx) + at(x1, y1) * tx;
        // Same bounds as a single multiplier: extreme weights make the
        // single-cell picks choose patterns that lead into contradictions.
        (top * (1.0 - ty) + bottom * ty).exp().clamp(MULT_MIN, MULT_MAX)
    }

    fn block_of(&self, cell: usize) -> usize {
        let bs = self.params.region_size;
        (cell % self.w) / bs + (cell / self.w) / bs * self.rbw
    }

    /// Set up the regional budgets after the initial propagation.
    fn plan_regions(&mut self, reg_bits: &[u64]) {
        self.rbw = 0;
        self.rbh = 0;
        self.region_targets.clear();
        self.region_count.clear();
        self.region_mult.clear();
        self.region_total.clear();
        self.region_dirty.clear();
        let bs = self.params.region_size;
        if bs == 0 || self.regulated_mask() == 0 || self.params.density_strength <= 0.0 {
            return;
        }
        let nc = self.m.num_classes;
        let wl = self.wl;
        self.rbw = self.w.div_ceil(bs);
        self.rbh = self.h.div_ceil(bs);
        let nb = self.rbw * self.rbh;
        // Per block and class: cells that can still become that class.
        let class_bits: Vec<Vec<u64>> = (0..nc).map(|c| self.m.patterns_for_classes(1 << c)).collect();
        let mut weight = vec![0.0; nb * nc];
        for cell in 0..self.w * self.h {
            let dom = &self.wave[cell * wl..(cell + 1) * wl];
            if !dom.iter().zip(reg_bits).any(|(a, b)| a & b != 0) {
                continue;
            }
            let b = self.block_of(cell);
            for (c, bits) in class_bits.iter().enumerate() {
                if dom.iter().zip(bits).any(|(a, b)| a & b != 0) {
                    weight[b * nc + c] += 1.0;
                }
            }
        }
        let sample = self.m.sample_classes();
        let seed = (self.rng.next_u64() >> 32) as u32;
        self.region_targets = regions::plan(
            &sample,
            self.m.src_w,
            self.m.src_h,
            bs,
            self.rbw,
            self.rbh,
            &weight,
            &self.targets,
            seed,
        );
        self.region_total = (0..nb)
            .map(|b| {
                (0..nc)
                    .filter(|&c| self.targets[c] >= 0.0)
                    .map(|c| weight[b * nc + c])
                    .fold(0.0, f64::max)
            })
            .collect();
        self.region_count = vec![0; nb * nc];
        for cell in 0..self.w * self.h {
            let c = self.cell_class[cell];
            if c != 255 {
                let b = self.block_of(cell);
                self.region_count[b * nc + c as usize] += 1;
            }
        }
        self.region_mult = vec![1.0; nb * nc];
        self.region_dirty = vec![true; nb];
    }

    /// Target share per block and class (`regions::plan` output), empty if
    /// regional budgets are off. Blocks are `region_size` cells wide.
    pub fn region_targets(&self) -> (&[f64], usize, usize) {
        (&self.region_targets, self.rbw, self.rbh)
    }

    /// Initialise the wave from the constraints and propagate. Unsatisfiable
    /// constraints are relaxed around the conflict (counted in
    /// `stats.relaxed`) instead of failing outright.
    pub fn reset(&mut self) -> Result<(), String> {
        self.stats = Stats::default();
        self.usage.iter_mut().for_each(|u| *u = 0);
        self.chunk_of.iter_mut().for_each(|c| *c = 0);
        self.next_chunk = 1;
        self.chunk_src.clear();
        let wl = self.wl;
        let all = self.m.patterns_for_classes(0);
        // Patterns that can have *some* neighbour in each direction. A cell
        // whose neighbour could still be anything only needs these.
        let mut any_dir = vec![0u64; 4 * wl];
        for d in 0..4 {
            for p in 0..self.m.p {
                let row = self.m.prop_row(d, p);
                for k in 0..wl {
                    any_dir[d * wl + k] |= row[k];
                }
            }
        }
        let mut domain_cache: HashMap<(u32, u8), Vec<u64>> = HashMap::new();
        let mut radius = 2;
        for _ in 0..200 {
            for cell in 0..self.w * self.h {
                let mask = self.allowed[cell];
                let mut sides = 0u8;
                for d in 0..4 {
                    if self.neighbor(cell, d).is_some() {
                        sides |= 1 << d;
                    }
                }
                let dom = domain_cache.entry((mask, sides)).or_insert_with(|| {
                    let mut dom = self.m.patterns_for_classes(mask);
                    for d in 0..4 {
                        if sides & (1 << d) != 0 {
                            // pattern here must be reachable from the neighbour in direction d
                            let from = &any_dir[OPPOSITE[d] * wl..(OPPOSITE[d] + 1) * wl];
                            dom.iter_mut().zip(from).for_each(|(a, b)| *a &= b);
                        }
                    }
                    dom
                });
                self.wave[cell * wl..(cell + 1) * wl].copy_from_slice(dom);
                // Neighbours were filtered against "anything", so propagation
                // only has to account for what each cell lost relative to that.
                self.last_prop[cell * wl..(cell + 1) * wl].copy_from_slice(&all);
            }
            self.recount_all();
            self.clear_history();
            let mut empty = None;
            for cell in 0..self.w * self.h {
                if self.count[cell] == 0 {
                    empty = Some(cell);
                    break;
                }
                if self.wave[cell * wl..(cell + 1) * wl] != all[..] {
                    self.push(cell);
                }
            }
            let ok = match empty {
                Some(cell) => {
                    self.contradiction = Some(cell);
                    self.clear_queue();
                    false
                }
                None => self.propagate(),
            };
            self.clear_history();
            if ok {
                self.base.copy_from_slice(&self.wave);
                let mask = self.regulated_mask();
                let reg_bits = self.m.patterns_for_classes(mask);
                self.regulated_total = if mask == 0 {
                    0.0
                } else {
                    (0..self.w * self.h)
                        .filter(|&c| {
                            self.wave[c * wl..(c + 1) * wl]
                                .iter()
                                .zip(&reg_bits)
                                .any(|(a, b)| a & b != 0)
                        })
                        .count() as f64
                };
                self.plan_regions(&reg_bits);
                self.best_progress = self.progress();
                self.bt_since_progress = 0;
                self.status = if self.undecided == 0 {
                    Status::Done
                } else {
                    Status::Running
                };
                return Ok(());
            }
            // Relax constraints around the conflict and try again. The
            // contradiction often surfaces away from its cause, so grow the
            // radius whenever relaxing changed nothing.
            let center = self.contradiction.take().unwrap_or(0);
            loop {
                let before = self.stats.relaxed;
                self.for_square(center, radius, |s, cell| {
                    if s.allowed[cell] != 0 {
                        s.allowed[cell] = 0;
                        s.stats.relaxed += 1;
                    }
                });
                if self.stats.relaxed != before || radius > self.w.max(self.h) {
                    break;
                }
                radius *= 2;
            }
        }
        self.status = Status::Failed;
        Err("constraints could not be satisfied".into())
    }

    /// Run up to `max_steps` observations.
    pub fn run(&mut self, max_steps: usize) -> Status {
        for _ in 0..max_steps {
            if self.step() != Status::Running {
                break;
            }
        }
        self.status
    }

    pub fn step(&mut self) -> Status {
        if self.status != Status::Running {
            return self.status;
        }
        if self.decisions.is_empty() {
            self.clear_history();
        } else if self.decisions.len() > MAX_DECISIONS {
            self.forget_old_decisions();
        }
        let Some(cell) = self.pick_cell() else {
            self.status = Status::Done;
            return self.status;
        };
        self.stats.steps += 1;
        self.update_density();

        // When a class lags far behind, plant a chunk of it in untouched
        // territory now and then: next to the already generated area the
        // wave rarely admits it any more.
        if let Some((seed, lag)) = self.seed_candidate() {
            if self.rng.f64() < ((lag - 1.0) / 20.0).min(0.5) {
                if self.try_chunk(seed, SEED_EDGE) {
                    self.stats.seeds += 1;
                    self.after_success();
                    return self.status;
                }
            }
        }

        if self.params.chunk_max > 1 && self.try_chunk(cell, usize::MAX) {
            self.after_success();
            return self.status;
        }

        let pattern = self.weighted_pick(cell);
        let mark = self.trail_cells.len();
        self.decisions.push(Decision {
            mark,
            cell,
            pattern,
            chunk: None,
        });
        self.set_single(cell, pattern);
        self.push(cell);
        if self.propagate() {
            self.stats.single_cells += 1;
            self.after_success();
        } else {
            self.backtrack();
        }
        if self.undecided == 0 && self.status == Status::Running {
            self.status = Status::Done;
        }
        self.status
    }

    /// Re-open the cells where `mask[cell] != 0` and solve them again while
    /// keeping everything else. Grows the region if the border makes it
    /// unsolvable.
    pub fn regenerate(&mut self, mask: &[u8]) {
        let mut region: Vec<bool> = mask.iter().map(|&m| m != 0).collect();
        if region.len() != self.w * self.h || !region.iter().any(|&r| r) {
            return;
        }
        self.decisions.clear();
        self.clear_history();
        for _ in 0..6 {
            if self.reopen(&region) {
                self.finish_reset();
                return;
            }
            region = self.dilate(&region, 2);
        }
        self.full_reset();
    }

    /// Class per cell: the class if collapsed, `128 + class` if the cell is
    /// open but every remaining pattern has the same class, 255 otherwise.
    pub fn classes(&self) -> Vec<u8> {
        let wl = self.wl;
        (0..self.w * self.h)
            .map(|cell| {
                let dom = &self.wave[cell * wl..(cell + 1) * wl];
                if self.count[cell] == 1 {
                    return self.m.class_of[first_bit(dom)];
                }
                let mut found = 255u8;
                for c in 0..self.m.num_classes {
                    let bits = &self.m.class_bits[c * wl..(c + 1) * wl];
                    if dom.iter().zip(bits).any(|(a, b)| a & b != 0) {
                        if found != 255 {
                            return 255;
                        }
                        found = c as u8;
                    }
                }
                if found == 255 {
                    255
                } else {
                    128 + found
                }
            })
            .collect()
    }

    /// Chunk id per cell (0 = collapsed on its own or still open).
    pub fn chunks(&self) -> &[u32] {
        &self.chunk_of
    }

    /// For every collapsed cell, the sample position (index into the
    /// model's source grid) whose image content should be drawn there, or -1.
    ///
    /// Chunk cells use the rectangle they were copied from, so a chunk is one
    /// seamless piece of the template. Other cells prefer to continue the
    /// source of their left or upper neighbour (coherent synthesis), and fall
    /// back to any sample position with the same pattern, then with the same
    /// class. The result is deterministic for a given map.
    pub fn source_map(&self) -> Vec<i32> {
        let m = &self.m;
        let cells = self.w * self.h;
        let mut out = vec![-1i32; cells];
        for cell in 0..cells {
            let id = self.chunk_of[cell];
            if id == 0 || self.count[cell] != 1 {
                continue;
            }
            let (rx, ry, sx, sy) = self.chunk_src[id as usize - 1];
            let (x, y) = (cell % self.w, cell / self.w);
            out[cell] = (sx + x - rx + (sy + y - ry) * m.src_w) as i32;
        }
        let mut by_class: Vec<Vec<u32>> = vec![Vec::new(); m.num_classes];
        for (pos, &pat) in m.src_pat.iter().enumerate() {
            by_class[m.class_of[pat as usize] as usize].push(pos as u32);
        }
        for cell in 0..cells {
            if out[cell] >= 0 {
                continue;
            }
            let Some(pat) = self.pattern_at(cell) else { continue };
            let (x, y) = (cell % self.w, cell / self.w);
            let fits = |pos: i64| -> bool {
                pos >= 0 && (pos as usize) < m.src_pat.len() && m.src_pat[pos as usize] as usize == pat
            };
            let mut choice = None;
            if x > 0 && out[cell - 1] >= 0 {
                let q = out[cell - 1] as i64;
                if (q as usize % m.src_w) + 1 < m.src_w && fits(q + 1) {
                    choice = Some(q + 1);
                }
            }
            if choice.is_none() && y > 0 && out[cell - self.w] >= 0 {
                let q = out[cell - self.w] as i64 + m.src_w as i64;
                if fits(q) {
                    choice = Some(q);
                }
            }
            let h = (cell as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 33;
            let choice = choice.or_else(|| {
                let list = &m.positions_of[pat];
                (!list.is_empty()).then(|| list[h as usize % list.len()] as i64)
            });
            let choice = choice.or_else(|| {
                let list = &by_class[m.class_of[pat] as usize];
                (!list.is_empty()).then(|| list[h as usize % list.len()] as i64)
            });
            out[cell] = choice.map_or(-1, |c| c as i32);
        }
        out
    }

    /// Pattern id of a collapsed cell.
    pub fn pattern_at(&self, cell: usize) -> Option<usize> {
        (self.count[cell] == 1).then(|| first_bit(&self.wave[cell * self.wl..(cell + 1) * self.wl]))
    }

    // ------------------------------------------------------------------
    // Observation

    fn pick_cell(&mut self) -> Option<usize> {
        if self.undecided == 0 {
            return None;
        }
        let mut best = None;
        let mut best_h = f64::MAX;
        for cell in 0..self.w * self.h {
            if self.count[cell] > 1 {
                let h = self.entropy[cell] + self.rng.f64() * 1e-3;
                if h < best_h {
                    best_h = h;
                    best = Some(cell);
                }
            }
        }
        best
    }

    /// Where to plant a lagging class, and how far it lags (> 2). Without
    /// regional budgets: any open cell, judged by the global lag. With them:
    /// among a few random open cells, the one whose surroundings lag the
    /// most, strongly preferring cells next to that class already placed,
    /// so ranges and forests grow on instead of scattering into specks.
    fn seed_candidate(&mut self) -> Option<(usize, f64)> {
        if self.params.chunk_max <= 1 {
            return None;
        }
        let nc = self.m.num_classes;
        if self.region_mult.is_empty() {
            let lag = self.density.iter().copied().fold(1.0, f64::max);
            return if lag > 2.0 {
                self.random_open_cell().map(|c| (c, lag))
            } else {
                None
            };
        }
        let mut best: Option<(usize, f64, f64)> = None;
        for _ in 0..16 {
            let cell = self.rng.below(self.w * self.h);
            if self.count[cell] <= 1 {
                continue;
            }
            let (class, lag) = (0..nc)
                .map(|c| (c, self.mult(cell, c)))
                .fold((0, 1.0), |a, b| if b.1 > a.1 { b } else { a });
            if lag <= 2.0 {
                continue;
            }
            let score = if self.near_class(cell, class as u8, 2) {
                lag * 4.0
            } else if self.open_around(cell) {
                lag
            } else {
                continue;
            };
            if best.is_none_or(|b| score > b.2) {
                best = Some((cell, lag, score));
            }
        }
        best.map(|b| (b.0, b.1))
    }

    /// Whether a cell of `class` is collapsed within `r` cells of `cell`.
    fn near_class(&self, cell: usize, class: u8, r: isize) -> bool {
        let (x, y) = ((cell % self.w) as isize, (cell / self.w) as isize);
        (-r..=r).any(|dy| {
            (-r..=r).any(|dx| {
                let (nx, ny) = (x + dx, y + dy);
                nx >= 0
                    && ny >= 0
                    && nx < self.w as isize
                    && ny < self.h as isize
                    && self.cell_class[nx as usize + ny as usize * self.w] == class
            })
        })
    }

    /// Whether the 3x3 surroundings of `cell` are all still open.
    fn open_around(&self, cell: usize) -> bool {
        let (x, y) = ((cell % self.w) as isize, (cell / self.w) as isize);
        (-1..=1).all(|dy| {
            (-1..=1).all(|dx| {
                let (nx, ny) = (x + dx, y + dy);
                nx < 0
                    || ny < 0
                    || nx >= self.w as isize
                    || ny >= self.h as isize
                    || self.count[nx as usize + ny as usize * self.w] > 1
            })
        })
    }

    /// A random cell whose 3x3 surroundings are all still open.
    fn random_open_cell(&mut self) -> Option<usize> {
        for _ in 0..64 {
            let cell = self.rng.below(self.w * self.h);
            let (x, y) = ((cell % self.w) as isize, (cell / self.w) as isize);
            let open = (-1..=1).all(|dy| {
                (-1..=1).all(|dx| {
                    let (nx, ny) = (x + dx, y + dy);
                    nx < 0
                        || ny < 0
                        || nx >= self.w as isize
                        || ny >= self.h as isize
                        || self.count[nx as usize + ny as usize * self.w] > 1
                })
            });
            if open {
                return Some(cell);
            }
        }
        None
    }

    fn weighted_pick(&mut self, cell: usize) -> usize {
        let dom = &self.wave[cell * self.wl..(cell + 1) * self.wl];
        let m = &self.m;
        let mult: Vec<f64> = (0..m.num_classes).map(|c| self.mult(cell, c)).collect();
        let weight = |p: usize| m.weights[p] * mult[m.class_of[p] as usize];
        let total: f64 = BitIter::new(dom).map(weight).sum();
        let mut r = self.rng.f64() * total;
        let mut last = 0;
        for p in BitIter::new(dom) {
            r -= weight(p);
            last = p;
            if r <= 0.0 {
                return p;
            }
        }
        last
    }

    fn chunk_edge(&mut self) -> usize {
        let max = self.params.chunk_max.max(1) as f64;
        let noise = self.params.chunk_noise.clamp(0.0, 1.0);
        let shrink = noise * self.rng.f64() * (max - 1.0);
        (max - shrink).round().max(1.0) as usize
    }

    /// Copy a rectangle of at most `max_edge` cells a side from the template
    /// around `cell`, shrinking it until a placement fits.
    fn try_chunk(&mut self, cell: usize, max_edge: usize) -> bool {
        let (cx, cy) = (cell % self.w, cell / self.w);
        let mut rw = self.chunk_edge().min(max_edge).min(self.w).min(self.m.src_w);
        let mut rh = self.chunk_edge().min(max_edge).min(self.h).min(self.m.src_h);
        while rw * rh > 1 {
            if let Some((rect, sx, sy)) = self.find_source(cx, cy, rw, rh) {
                let mark = self.trail_cells.len();
                for j in 0..rect.h {
                    for i in 0..rect.w {
                        let c = rect.x + i + (rect.y + j) * self.w;
                        let pat = self.m.src_pat[sx + i + (sy + j) * self.m.src_w] as usize;
                        if self.count[c] != 1 {
                            self.set_single(c, pat);
                        }
                        self.push(c);
                    }
                }
                if self.restrict_ring(rect, sx, sy) && self.propagate() {
                    let pattern = self.pattern_at(cell).unwrap_or(0);
                    self.decisions.push(Decision {
                        mark,
                        cell,
                        pattern,
                        chunk: Some(rect),
                    });
                    let id = self.next_chunk;
                    self.next_chunk += 1;
                    self.chunk_src.push((rect.x, rect.y, sx, sy));
                    for j in 0..rect.h {
                        for i in 0..rect.w {
                            self.chunk_of[rect.x + i + (rect.y + j) * self.w] = id;
                            self.usage[sx + i + (sy + j) * self.m.src_w] += 1;
                        }
                    }
                    self.stats.chunks += 1;
                    self.stats.chunk_cells += (rect.w * rect.h) as u32;
                    return true;
                }
                self.undo(mark);
                self.contradiction = None;
                self.stats.chunk_fails += 1;
            }
            if rw >= rh && rw > 1 {
                rw /= 2;
            } else {
                rh = (rh / 2).max(1);
            }
        }
        false
    }

    /// Find a placement of a `rw x rh` rectangle containing `(cx, cy)` and a
    /// source origin whose patterns are all still allowed in the wave.
    fn find_source(&mut self, cx: usize, cy: usize, rw: usize, rh: usize) -> Option<(Rect, usize, usize)> {
        let ox = (cx as isize - self.rng.below(rw) as isize).clamp(0, (self.w - rw) as isize) as usize;
        let oy = (cy as isize - self.rng.below(rh) as isize).clamp(0, (self.h - rh) as isize) as usize;
        let rect = Rect {
            x: ox,
            y: oy,
            w: rw,
            h: rh,
        };
        let (ax, ay) = (cx - ox, cy - oy);
        let anchor = cx + cy * self.w;
        let wl = self.wl;
        let m = Rc::clone(&self.m);

        let mut candidates = std::mem::take(&mut self.candidates);
        candidates.clear();
        for p in BitIter::new(&self.wave[anchor * wl..(anchor + 1) * wl]) {
            candidates.extend_from_slice(&m.positions_of[p]);
        }
        let mut found: Vec<(f64, f64, usize, usize)> = Vec::new();
        // Classes the density control wants more of, for targeted sampling.
        let anchor_mult: Vec<f64> = (0..m.num_classes).map(|c| self.mult(anchor, c)).collect();
        let wanted: Vec<(usize, f64)> = (0..m.num_classes)
            .filter(|&c| anchor_mult[c] > 1.2 && !m.positions_by_class[c].is_empty())
            .map(|c| (c, anchor_mult[c] - 1.0))
            .collect();
        let wanted_total: f64 = wanted.iter().map(|w| w.1).sum();
        if !candidates.is_empty() {
            for t in 0..CHUNK_TRIES.min(candidates.len() * 2 + if wanted.is_empty() { 0 } else { CHUNK_TRIES }) {
                let (sx, sy) = if t % 2 == 1 && !wanted.is_empty() {
                    // Targeted: put a cell of a wanted class somewhere inside
                    // the rectangle; the fit check below rejects it if the
                    // anchor cell cannot take that placement.
                    let mut r = self.rng.f64() * wanted_total;
                    let mut class = wanted[0].0;
                    for &(c, w) in &wanted {
                        class = c;
                        r -= w;
                        if r <= 0.0 {
                            break;
                        }
                    }
                    let list = &m.positions_by_class[class];
                    let p = list[self.rng.below(list.len())] as usize;
                    let (px, py) = (p % m.src_w, p / m.src_w);
                    let (i, j) = (self.rng.below(rw), self.rng.below(rh));
                    if px < i || py < j {
                        continue;
                    }
                    (px - i, py - j)
                } else {
                    let q = candidates[self.rng.below(candidates.len())] as usize;
                    let (qx, qy) = (q % m.src_w, q / m.src_w);
                    if qx < ax || qy < ay {
                        continue;
                    }
                    (qx - ax, qy - ay)
                };
                if sx + rw > m.src_w || sy + rh > m.src_h {
                    continue;
                }
                if !self.source_fits(&m, rect, sx, sy) {
                    continue;
                }
                let mut used = 0u32;
                let mut gain = 0.0;
                for j in 0..rh {
                    for i in 0..rw {
                        let pos = sx + i + (sy + j) * m.src_w;
                        used += self.usage[pos];
                        let class = m.class_of[m.src_pat[pos] as usize] as usize;
                        gain += self.mult(ox + i + (oy + j) * self.w, class).ln();
                    }
                }
                // Average pull of the chunk's content (log of the density
                // multipliers): positive when it brings under-represented
                // classes, negative when it brings classes not wanted here.
                // Weighted strongly enough to beat the ring heuristic, which
                // otherwise favours plain chunks.
                let gain = GAIN_WEIGHT * gain / (rw * rh) as f64;
                // Prefer sources whose surroundings also fit the cells around
                // the rectangle: that predicts whether the chunk will
                // propagate cleanly (adjacency alone misses diagonal effects).
                let ring_misfit = self.ring_misfit(&m, rect, sx, sy);
                let score = ring_misfit * 4.0 - gain
                    + used as f64 / (rw * rh) as f64 * self.params.copy_penalty
                    + self.rng.f64() * 0.5;
                found.push((ring_misfit, score, sx, sy));
                if found.len() >= CHUNK_CANDIDATES {
                    break;
                }
            }
        }
        self.candidates = candidates;
        // Fit comes first: the density pull may only choose among candidates
        // that fit about as well as the best one, or a strong pull would
        // force in pieces that cause contradictions later.
        let best_fit = found.iter().map(|f| f.0).fold(f64::INFINITY, f64::min);
        // A chunk whose source surroundings do not match what is already
        // generated around it is not placed at all (the caller tries a
        // smaller one): otherwise e.g. a piece of solid mountain lands next
        // to finished plains and leaves a straight, rectangular edge. Edges
        // should come from edges in the template.
        found
            .into_iter()
            .filter(|f| f.0 <= best_fit + FIT_TOLERANCE && f.0 <= MAX_RING_MISFIT)
            .min_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
            .map(|(_, _, sx, sy)| (rect, sx, sy))
    }

    /// Fraction of the in-bounds ring around `rect` whose source pattern
    /// (from the same offset around `sx, sy`) is not allowed in the wave.
    fn ring_misfit(&self, m: &Model, rect: Rect, sx: usize, sy: usize) -> f64 {
        let wl = self.wl;
        let (mut total, mut bad) = (0u32, 0u32);
        let (x0, y0) = (rect.x as isize - 1, rect.y as isize - 1);
        for j in -1..=rect.h as isize {
            for i in -1..=rect.w as isize {
                if i >= 0 && j >= 0 && i < rect.w as isize && j < rect.h as isize {
                    continue;
                }
                let (gx, gy) = (x0 + 1 + i, y0 + 1 + j);
                if gx < 0 || gy < 0 || gx >= self.w as isize || gy >= self.h as isize {
                    continue;
                }
                let cell = gx as usize + gy as usize * self.w;
                total += 1;
                let (qx, qy) = (sx as isize + i, sy as isize + j);
                if qx < 0 || qy < 0 || qx >= m.src_w as isize || qy >= m.src_h as isize {
                    bad += 1;
                    continue;
                }
                let pat = m.src_pat[qx as usize + qy as usize * m.src_w] as usize;
                if self.wave[cell * wl + pat / 64] >> (pat % 64) & 1 == 0 {
                    bad += 1;
                }
            }
        }
        if total == 0 {
            0.0
        } else {
            bad as f64 / total as f64
        }
    }

    /// Continue the source's shape one cell beyond a placed chunk: open cells
    /// around `rect` may only take the class the template has next to the
    /// source. A chunk border then only becomes an area edge (forest to
    /// plain, range to plain) where the template has that edge too; inside
    /// an area the area goes on, and its outline is left to edge pieces of
    /// the template and to the patterns.
    fn restrict_ring(&mut self, rect: Rect, sx: usize, sy: usize) -> bool {
        let m = Rc::clone(&self.m);
        let wl = self.wl;
        for j in -1..=rect.h as isize {
            for i in -1..=rect.w as isize {
                if i >= 0 && j >= 0 && i < rect.w as isize && j < rect.h as isize {
                    continue;
                }
                let (gx, gy) = (rect.x as isize + i, rect.y as isize + j);
                let (qx, qy) = (sx as isize + i, sy as isize + j);
                if gx < 0 || gy < 0 || gx >= self.w as isize || gy >= self.h as isize {
                    continue;
                }
                if qx < 0 || qy < 0 || qx >= m.src_w as isize || qy >= m.src_h as isize {
                    continue;
                }
                let cell = gx as usize + gy as usize * self.w;
                if self.count[cell] <= 1 {
                    continue;
                }
                let class = m.class_of[m.src_pat[qx as usize + qy as usize * m.src_w] as usize] as usize;
                let bits = &m.class_bits[class * wl..(class + 1) * wl];
                let dom = &self.wave[cell * wl..(cell + 1) * wl];
                if dom.iter().zip(bits).all(|(d, b)| d & !b == 0) {
                    continue;
                }
                if dom.iter().zip(bits).all(|(d, b)| d & b == 0) {
                    // The wave already rules that class out here.
                    self.contradiction = Some(cell);
                    return false;
                }
                self.record(cell);
                for k in 0..wl {
                    self.wave[cell * wl + k] &= bits[k];
                }
                self.update_cell(cell);
                self.push(cell);
            }
        }
        true
    }

    fn source_fits(&self, m: &Model, rect: Rect, sx: usize, sy: usize) -> bool {
        let wl = self.wl;
        for j in 0..rect.h {
            for i in 0..rect.w {
                let pat = m.src_pat[sx + i + (sy + j) * m.src_w] as usize;
                let cell = rect.x + i + (rect.y + j) * self.w;
                if self.wave[cell * wl + pat / 64] >> (pat % 64) & 1 == 0 {
                    return false;
                }
            }
        }
        true
    }

    // ------------------------------------------------------------------
    // Contradictions

    fn after_success(&mut self) {
        let progress = self.progress();
        if progress > self.best_progress {
            self.best_progress = progress;
            self.bt_since_progress = 0;
        }
        if self.undecided == 0 {
            self.status = Status::Done;
        }
    }

    fn backtrack(&mut self) {
        loop {
            self.stats.backtracks += 1;
            self.bt_since_progress += 1;
            let contradiction = self.contradiction.take();
            if self.bt_since_progress > self.params.max_backtracks || self.decisions.is_empty() {
                let center = contradiction.or(self.decisions.last().map(|d| d.cell)).unwrap_or(0);
                self.local_reset(center);
                return;
            }
            let d = self.decisions.pop().unwrap();
            self.undo(d.mark);
            if let Some(rect) = d.chunk {
                for j in 0..rect.h {
                    for i in 0..rect.w {
                        self.chunk_of[rect.x + i + (rect.y + j) * self.w] = 0;
                    }
                }
            }
            if self.ban(d.cell, d.pattern) && self.propagate() {
                return;
            }
        }
    }

    fn local_reset(&mut self, center: usize) {
        self.stats.resets += 1;
        self.decisions.clear();
        self.clear_history();
        let mut radius = self.params.reset_radius.max(1);
        loop {
            let mut region = vec![false; self.w * self.h];
            self.for_square(center, radius, |_, cell| region[cell] = true);
            if self.reopen(&region) {
                break;
            }
            radius *= 2;
            if radius > self.w.max(self.h) {
                self.full_reset();
                break;
            }
        }
        self.finish_reset();
        if self.stats.resets as usize > self.params.max_resets {
            self.status = Status::Failed;
        }
    }

    /// Reset `region` to its initial domains and propagate from it and its
    /// border. Rolls back and returns false on contradiction.
    fn reopen(&mut self, region: &[bool]) -> bool {
        self.clear_history();
        let wl = self.wl;
        for cell in 0..self.w * self.h {
            if !region[cell] {
                continue;
            }
            self.record(cell);
            self.wave[cell * wl..(cell + 1) * wl].copy_from_slice(&self.base[cell * wl..(cell + 1) * wl]);
            self.update_cell(cell);
            self.chunk_of[cell] = 0;
        }
        for cell in 0..self.w * self.h {
            if region[cell] {
                self.push_full(cell);
                for d in 0..4 {
                    if let Some(nb) = self.neighbor(cell, d) {
                        if !region[nb] {
                            self.push_full(nb);
                        }
                    }
                }
            }
        }
        if self.propagate() {
            self.clear_history();
            true
        } else {
            self.undo(0);
            self.contradiction = None;
            false
        }
    }

    fn full_reset(&mut self) {
        self.wave.copy_from_slice(&self.base);
        self.last_prop.copy_from_slice(&self.base);
        self.recount_all();
        self.chunk_of.iter_mut().for_each(|c| *c = 0);
        self.clear_history();
    }

    fn finish_reset(&mut self) {
        self.decisions.clear();
        self.clear_history();
        self.best_progress = self.progress();
        self.bt_since_progress = 0;
        self.status = if self.undecided == 0 {
            Status::Done
        } else {
            Status::Running
        };
    }

    fn forget_old_decisions(&mut self) {
        let keep_from = self.decisions.len() / 2;
        let cut = self.decisions[keep_from].mark;
        self.decisions.drain(..keep_from);
        for d in self.decisions.iter_mut() {
            d.mark -= cut;
        }
        self.trail_cells.drain(..cut);
        self.trail_words.drain(..cut * self.wl);
    }

    // ------------------------------------------------------------------
    // Propagation

    fn propagate(&mut self) -> bool {
        let wl = self.wl;
        while let Some(c) = self.queue.pop() {
            let c = c as usize;
            self.in_queue[c] = false;
            let mut n_removed = 0u32;
            for k in 0..wl {
                let r = self.last_prop[c * wl + k] & !self.wave[c * wl + k];
                self.removed[k] = r;
                n_removed += r.count_ones();
            }
            let by_support = self.full[c] || n_removed >= self.count[c] || self.supports_cached(c);
            self.full[c] = false;
            self.last_prop[c * wl..(c + 1) * wl].copy_from_slice(&self.wave[c * wl..(c + 1) * wl]);
            if n_removed == 0 && !by_support {
                continue;
            }
            if by_support {
                self.compute_supports(c);
            }
            for d in 0..4 {
                let Some(nb) = self.neighbor(c, d) else { continue };
                if by_support {
                    // lost = dom(nb) & !support
                    for k in 0..wl {
                        self.lost[k] = self.wave[nb * wl + k] & !self.sup[d * wl + k];
                    }
                } else {
                    self.lost_by_removal(c, nb, d);
                }
                if self.lost.iter().all(|&l| l == 0) {
                    continue;
                }
                self.record(nb);
                let mut any = 0u64;
                for k in 0..wl {
                    self.wave[nb * wl + k] &= !self.lost[k];
                    any |= self.wave[nb * wl + k];
                }
                self.update_cell(nb);
                if any == 0 {
                    self.contradiction = Some(nb);
                    self.clear_queue();
                    return false;
                }
                self.push(nb);
            }
        }
        true
    }

    /// Patterns of `nb` (at direction `d` of `c`) that lost their last
    /// support in `c` because of the patterns in `self.removed`.
    fn lost_by_removal(&mut self, c: usize, nb: usize, d: usize) {
        let wl = self.wl;
        let m = &self.m;
        // candidates: patterns of nb that were supported by a removed pattern
        self.lost.iter_mut().for_each(|l| *l = 0);
        for r in BitIter::new(&self.removed) {
            let row = m.prop_row(d, r);
            for k in 0..wl {
                self.lost[k] |= row[k];
            }
        }
        let dom_c = &self.wave[c * wl..(c + 1) * wl];
        let opp = OPPOSITE[d];
        for k in 0..wl {
            let mut cand = self.lost[k] & self.wave[nb * wl + k];
            let mut keep_lost = 0u64;
            while cand != 0 {
                let b = cand.trailing_zeros() as usize;
                cand &= cand - 1;
                let q = k * 64 + b;
                let back = m.prop_row(opp, q);
                if !back.iter().zip(dom_c).any(|(a, b)| a & b != 0) {
                    keep_lost |= 1 << b;
                }
            }
            self.lost[k] = keep_lost;
        }
    }

    /// Whether the supports of `c`'s current domain are already cached
    /// (cheap to use, so preferred over removal-based propagation).
    fn supports_cached(&self, c: usize) -> bool {
        if self.count[c] < CACHE_MIN_COUNT {
            return false;
        }
        let dom = &self.wave[c * self.wl..(c + 1) * self.wl];
        matches!(self.sup_cache.get(&hash_words(dom)), Some((d, _)) if d.as_slice() == dom)
    }

    fn compute_supports(&mut self, c: usize) {
        let wl = self.wl;
        let dom = &self.wave[c * wl..(c + 1) * wl];
        let use_cache = self.count[c] >= CACHE_MIN_COUNT;
        let key = if use_cache { hash_words(dom) } else { 0 };
        if use_cache {
            if let Some((d, s)) = self.sup_cache.get(&key) {
                if d.as_slice() == dom {
                    self.sup.copy_from_slice(s);
                    return;
                }
            }
        }
        self.sup.iter_mut().for_each(|s| *s = 0);
        let p_count = self.m.p;
        for p in BitIter::new(dom) {
            for d in 0..4 {
                let row = (d * p_count + p) * wl;
                for k in 0..wl {
                    self.sup[d * wl + k] |= self.m.prop[row + k];
                }
            }
        }
        if use_cache {
            if self.sup_cache.len() >= CACHE_MAX_ENTRIES {
                self.sup_cache.clear();
            }
            self.sup_cache.insert(key, (dom.to_vec(), self.sup.clone()));
        }
    }

    // ------------------------------------------------------------------
    // Cell state helpers

    fn set_single(&mut self, cell: usize, pattern: usize) {
        self.record(cell);
        let wl = self.wl;
        self.wave[cell * wl..(cell + 1) * wl].iter_mut().for_each(|w| *w = 0);
        self.wave[cell * wl + pattern / 64] = 1 << (pattern % 64);
        self.update_cell(cell);
    }

    fn ban(&mut self, cell: usize, pattern: usize) -> bool {
        let wl = self.wl;
        if self.wave[cell * wl + pattern / 64] >> (pattern % 64) & 1 == 0 {
            return true;
        }
        self.record(cell);
        self.wave[cell * wl + pattern / 64] &= !(1 << (pattern % 64));
        self.update_cell(cell);
        if self.count[cell] == 0 {
            self.contradiction = Some(cell);
            return false;
        }
        self.push(cell);
        true
    }

    fn record(&mut self, cell: usize) {
        let wl = self.wl;
        self.trail_cells.push(cell as u32);
        self.trail_words
            .extend_from_slice(&self.wave[cell * wl..(cell + 1) * wl]);
    }

    fn undo(&mut self, mark: usize) {
        let wl = self.wl;
        while self.trail_cells.len() > mark {
            let cell = self.trail_cells.pop().unwrap() as usize;
            let start = self.trail_words.len() - wl;
            self.wave[cell * wl..(cell + 1) * wl].copy_from_slice(&self.trail_words[start..]);
            self.last_prop[cell * wl..(cell + 1) * wl].copy_from_slice(&self.trail_words[start..]);
            self.trail_words.truncate(start);
            self.update_cell(cell);
        }
    }

    fn clear_history(&mut self) {
        self.trail_cells.clear();
        self.trail_words.clear();
    }

    /// Recompute count/entropy of a cell after its domain changed.
    fn update_cell(&mut self, cell: usize) {
        let wl = self.wl;
        let dom = &self.wave[cell * wl..(cell + 1) * wl];
        let before = self.count[cell];
        let count: u32 = dom.iter().map(|w| w.count_ones()).sum();
        if before > 1 && count <= 1 {
            self.undecided -= 1;
        } else if before <= 1 && count > 1 {
            self.undecided += 1;
        }
        self.count[cell] = count;
        let class = if count == 1 {
            self.m.class_of[first_bit(dom)]
        } else {
            255
        };
        let old = self.cell_class[cell];
        if old != class {
            if old != 255 {
                self.class_count[old as usize] -= 1;
            }
            if class != 255 {
                self.class_count[class as usize] += 1;
            }
            self.cell_class[cell] = class;
            if !self.region_count.is_empty() {
                let (b, nc) = (self.block_of(cell), self.m.num_classes);
                if old != 255 {
                    self.region_count[b * nc + old as usize] -= 1;
                }
                if class != 255 {
                    self.region_count[b * nc + class as usize] += 1;
                }
                self.region_dirty[b] = true;
            }
        }
        if count > 1 {
            let (mut sw, mut swlw) = (0.0, 0.0);
            for p in BitIter::new(dom) {
                sw += self.m.weights[p];
                swlw += self.m.weight_log_weights[p];
            }
            self.entropy[cell] = sw.ln() - swlw / sw;
        }
    }

    fn recount_all(&mut self) {
        self.count.iter_mut().for_each(|c| *c = 2);
        self.cell_class.iter_mut().for_each(|c| *c = 255);
        self.class_count.iter_mut().for_each(|c| *c = 0);
        self.region_count.iter_mut().for_each(|c| *c = 0);
        self.region_dirty.iter_mut().for_each(|d| *d = true);
        self.undecided = self.w * self.h;
        for cell in 0..self.w * self.h {
            self.update_cell(cell);
        }
    }

    fn progress(&self) -> usize {
        self.w * self.h - self.undecided
    }

    fn push(&mut self, cell: usize) {
        if !self.in_queue[cell] {
            self.in_queue[cell] = true;
            self.queue.push(cell as u32);
        }
    }

    fn push_full(&mut self, cell: usize) {
        self.full[cell] = true;
        self.push(cell);
    }

    fn clear_queue(&mut self) {
        for &c in &self.queue {
            self.in_queue[c as usize] = false;
            self.full[c as usize] = false;
        }
        self.queue.clear();
    }

    fn neighbor(&self, cell: usize, d: usize) -> Option<usize> {
        let x = (cell % self.w) as i32 + DX[d];
        let y = (cell / self.w) as i32 + DY[d];
        (x >= 0 && y >= 0 && (x as usize) < self.w && (y as usize) < self.h).then(|| x as usize + y as usize * self.w)
    }

    fn for_square(&mut self, center: usize, radius: usize, mut f: impl FnMut(&mut Self, usize)) {
        let (cx, cy) = ((center % self.w) as isize, (center / self.w) as isize);
        let r = radius as isize;
        for y in (cy - r).max(0)..=(cy + r).min(self.h as isize - 1) {
            for x in (cx - r).max(0)..=(cx + r).min(self.w as isize - 1) {
                f(self, x as usize + y as usize * self.w);
            }
        }
    }

    fn dilate(&self, region: &[bool], steps: usize) -> Vec<bool> {
        let mut cur = region.to_vec();
        for _ in 0..steps {
            let mut next = cur.clone();
            for cell in 0..cur.len() {
                if cur[cell] {
                    for d in 0..4 {
                        if let Some(nb) = self.neighbor(cell, d) {
                            next[nb] = true;
                        }
                    }
                }
            }
            cur = next;
        }
        cur
    }

    /// Check that every pair of adjacent collapsed cells is compatible.
    pub fn is_consistent(&self) -> bool {
        for cell in 0..self.w * self.h {
            let Some(a) = self.pattern_at(cell) else { continue };
            for d in 0..4 {
                if let Some(nb) = self.neighbor(cell, d) {
                    if let Some(b) = self.pattern_at(nb) {
                        if self.m.prop_row(d, a)[b / 64] >> (b % 64) & 1 == 0 {
                            return false;
                        }
                    }
                }
            }
        }
        true
    }
}

fn first_bit(words: &[u64]) -> usize {
    for (k, &w) in words.iter().enumerate() {
        if w != 0 {
            return k * 64 + w.trailing_zeros() as usize;
        }
    }
    0
}

fn hash_words(words: &[u64]) -> u64 {
    let mut h = 0xCBF2_9CE4_8422_2325u64;
    for &w in words {
        h = (h ^ w).wrapping_mul(0x100_0000_01B3).rotate_left(17);
    }
    h
}

struct BitIter<'a> {
    words: &'a [u64],
    k: usize,
    cur: u64,
}

impl<'a> BitIter<'a> {
    fn new(words: &'a [u64]) -> Self {
        BitIter {
            words,
            k: 0,
            cur: words.first().copied().unwrap_or(0),
        }
    }
}

impl Iterator for BitIter<'_> {
    type Item = usize;
    fn next(&mut self) -> Option<usize> {
        loop {
            if self.cur != 0 {
                let b = self.cur.trailing_zeros() as usize;
                self.cur &= self.cur - 1;
                return Some(self.k * 64 + b);
            }
            self.k += 1;
            if self.k >= self.words.len() {
                return None;
            }
            self.cur = self.words[self.k];
        }
    }
}
