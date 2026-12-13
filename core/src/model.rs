//! Overlapping WFC model: NxN patterns extracted from a sample grid, their
//! frequencies and the adjacency (overlap agreement) rules between them.
//!
//! Besides the classic data, the model keeps the *source position* of every
//! pattern. The solver uses it for chunk collapse: a whole rectangle of the
//! source is copied at once, and because neighbouring source windows always
//! agree on their overlap, the inside of a chunk is valid by construction.

use std::collections::HashMap;

/// Direction offsets: 0 = left, 1 = right, 2 = up, 3 = down.
pub const DX: [i32; 4] = [-1, 1, 0, 0];
pub const DY: [i32; 4] = [0, 0, -1, 1];
pub const OPPOSITE: [usize; 4] = [1, 0, 3, 2];

pub struct Model {
    /// Pattern edge length.
    pub n: usize,
    /// Number of unique patterns.
    pub p: usize,
    /// u64 words per pattern bitset.
    pub wl: usize,
    /// Number of classes (max class id + 1).
    pub num_classes: usize,
    /// Pattern cells, `p * n * n`, row-major per pattern.
    pub patterns: Vec<u8>,
    /// Occurrence count of each pattern.
    pub weights: Vec<f64>,
    pub weight_log_weights: Vec<f64>,
    /// Class shown for a cell collapsed to the pattern (its top-left cell).
    pub class_of: Vec<u8>,
    /// `prop[(d * p + i) * wl ..]`: bitset of patterns allowed at offset
    /// `d` of a cell holding pattern `i`.
    pub prop: Vec<u64>,
    /// Bitset of patterns per class (pattern's top-left cell == class).
    pub class_bits: Vec<u64>,
    /// Grid of valid source positions (window origins).
    pub src_w: usize,
    pub src_h: usize,
    /// Pattern id at each source position.
    pub src_pat: Vec<u32>,
    /// Source positions of each pattern (index into `src_pat`).
    pub positions_of: Vec<Vec<u32>>,
    /// Source positions per class of their pattern.
    pub positions_by_class: Vec<Vec<u32>>,
}

fn transform(pattern: &[u8], n: usize, f: impl Fn(usize, usize) -> (usize, usize)) -> Vec<u8> {
    let mut out = vec![0; n * n];
    for y in 0..n {
        for x in 0..n {
            let (sx, sy) = f(x, y);
            out[x + y * n] = pattern[sx + sy * n];
        }
    }
    out
}

fn agrees(a: &[u8], b: &[u8], dx: i32, dy: i32, n: usize) -> bool {
    let n = n as i32;
    let (xmin, xmax) = if dx < 0 { (0, dx + n) } else { (dx, n) };
    let (ymin, ymax) = if dy < 0 { (0, dy + n) } else { (dy, n) };
    for y in ymin..ymax {
        for x in xmin..xmax {
            if a[(x + n * y) as usize] != b[(x - dx + n * (y - dy)) as usize] {
                return false;
            }
        }
    }
    true
}

impl Model {
    /// Build a model from a `w * h` class grid.
    ///
    /// * `periodic` – the sample wraps around (windows may cross its edges).
    /// * `symmetry` – 1..=8 variants per window (1 = no rotation/reflection,
    ///   which is what maps need: mountains and lettering must not be mirrored).
    ///   Rotated/reflected variants only add weight and adjacency, they have
    ///   no source position and are never used for chunks.
    pub fn from_sample(
        sample: &[u8],
        w: usize,
        h: usize,
        n: usize,
        periodic: bool,
        symmetry: usize,
    ) -> Result<Model, String> {
        if n < 2 {
            return Err("pattern size must be at least 2".into());
        }
        if sample.len() != w * h {
            return Err(format!("sample has {} cells, expected {}", sample.len(), w * h));
        }
        if w < n || h < n {
            return Err("sample is smaller than the pattern size".into());
        }
        let symmetry = symmetry.clamp(1, 8);
        let (src_w, src_h) = if periodic { (w, h) } else { (w - n + 1, h - n + 1) };

        let mut index: HashMap<Vec<u8>, usize> = HashMap::new();
        let mut patterns: Vec<Vec<u8>> = Vec::new();
        let mut weights: Vec<f64> = Vec::new();
        let mut src_pat = vec![0u32; src_w * src_h];

        let mut intern = |pat: Vec<u8>, patterns: &mut Vec<Vec<u8>>, weights: &mut Vec<f64>| {
            let id = *index.entry(pat.clone()).or_insert_with(|| {
                patterns.push(pat);
                weights.push(0.0);
                patterns.len() - 1
            });
            weights[id] += 1.0;
            id
        };

        for sy in 0..src_h {
            for sx in 0..src_w {
                let mut window = vec![0u8; n * n];
                for y in 0..n {
                    for x in 0..n {
                        window[x + y * n] = sample[(sx + x) % w + ((sy + y) % h) * w];
                    }
                }
                let mut variants = Vec::with_capacity(8);
                variants.push(window.clone());
                if symmetry > 1 {
                    let rotate = |p: &[u8]| transform(p, n, |x, y| (n - 1 - y, x));
                    let reflect = |p: &[u8]| transform(p, n, |x, y| (n - 1 - x, y));
                    variants.push(reflect(&variants[0]));
                    variants.push(rotate(&variants[0]));
                    variants.push(reflect(&variants[2]));
                    variants.push(rotate(&variants[2]));
                    variants.push(reflect(&variants[4]));
                    variants.push(rotate(&variants[4]));
                    variants.push(reflect(&variants[6]));
                }
                let mut first = 0;
                for (k, v) in variants.into_iter().take(symmetry).enumerate() {
                    let id = intern(v, &mut patterns, &mut weights);
                    if k == 0 {
                        first = id;
                    }
                }
                src_pat[sx + sy * src_w] = first as u32;
            }
        }

        let p = patterns.len();
        let wl = p.div_ceil(64);
        let num_classes = sample.iter().copied().max().unwrap_or(0) as usize + 1;

        let mut prop = vec![0u64; 4 * p * wl];
        for d in 0..4 {
            for i in 0..p {
                let row = (d * p + i) * wl;
                for j in 0..p {
                    if agrees(&patterns[i], &patterns[j], DX[d], DY[d], n) {
                        prop[row + j / 64] |= 1 << (j % 64);
                    }
                }
            }
        }

        let class_of: Vec<u8> = patterns.iter().map(|pt| pt[0]).collect();
        let mut class_bits = vec![0u64; num_classes * wl];
        for (i, &c) in class_of.iter().enumerate() {
            class_bits[c as usize * wl + i / 64] |= 1 << (i % 64);
        }

        let mut positions_of = vec![Vec::new(); p];
        for (pos, &pat) in src_pat.iter().enumerate() {
            positions_of[pat as usize].push(pos as u32);
        }

        let mut positions_by_class = vec![Vec::new(); num_classes];
        for (pos, &pat) in src_pat.iter().enumerate() {
            positions_by_class[class_of[pat as usize] as usize].push(pos as u32);
        }

        let weight_log_weights = weights.iter().map(|w| w * w.ln()).collect();
        Ok(Model {
            n,
            p,
            wl,
            num_classes,
            patterns: patterns.concat(),
            weights,
            weight_log_weights,
            class_of,
            prop,
            class_bits,
            src_w,
            src_h,
            src_pat,
            positions_of,
            positions_by_class,
        })
    }

    #[inline]
    pub fn prop_row(&self, d: usize, pattern: usize) -> &[u64] {
        let start = (d * self.p + pattern) * self.wl;
        &self.prop[start..start + self.wl]
    }

    /// Class grid of the sample as seen by the model: the class of the
    /// pattern at every source position (`src_w * src_h`).
    pub fn sample_classes(&self) -> Vec<u8> {
        self.src_pat.iter().map(|&p| self.class_of[p as usize]).collect()
    }

    /// Bitset of all patterns whose class is in `mask` (0 = every class).
    pub fn patterns_for_classes(&self, mask: u32) -> Vec<u64> {
        let wl = self.wl;
        if mask == 0 {
            let mut all = vec![!0u64; wl];
            if self.p % 64 != 0 {
                all[wl - 1] = (1u64 << (self.p % 64)) - 1;
            }
            return all;
        }
        let mut out = vec![0u64; wl];
        for c in 0..self.num_classes.min(32) {
            if mask & (1 << c) != 0 {
                for k in 0..wl {
                    out[k] |= self.class_bits[c * wl + k];
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adjacency_is_symmetric() {
        let sample = crate::terrain::sample_map(40, 40, 3);
        let m = Model::from_sample(&sample, 40, 40, 3, false, 1).unwrap();
        for d in 0..4 {
            for i in 0..m.p {
                for j in 0..m.p {
                    let a = m.prop_row(d, i)[j / 64] >> (j % 64) & 1;
                    let b = m.prop_row(OPPOSITE[d], j)[i / 64] >> (i % 64) & 1;
                    assert_eq!(a, b);
                }
            }
        }
    }

    #[test]
    fn neighbouring_source_windows_agree() {
        let sample = crate::terrain::sample_map(40, 40, 9);
        let m = Model::from_sample(&sample, 40, 40, 3, false, 1).unwrap();
        for y in 0..m.src_h {
            for x in 0..m.src_w - 1 {
                let a = m.src_pat[x + y * m.src_w] as usize;
                let b = m.src_pat[x + 1 + y * m.src_w] as usize;
                assert_eq!(m.prop_row(1, a)[b / 64] >> (b % 64) & 1, 1);
            }
        }
    }

    #[test]
    fn symmetry_adds_variants_but_keeps_source_identity() {
        let sample = crate::terrain::sample_map(30, 30, 1);
        let plain = Model::from_sample(&sample, 30, 30, 3, false, 1).unwrap();
        let sym = Model::from_sample(&sample, 30, 30, 3, false, 8).unwrap();
        assert!(sym.p >= plain.p);
        for (pos, &pat) in sym.src_pat.iter().enumerate() {
            let (x, y) = (pos % sym.src_w, pos / sym.src_w);
            let pt = &sym.patterns[pat as usize * 9..pat as usize * 9 + 9];
            assert_eq!(pt[0], sample[x + y * 30]);
        }
    }
}
