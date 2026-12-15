//! Small learning tools on per-cell feature vectors (e.g. DINOv2 patch
//! features of a template map): clustering for an automatic first split,
//! and a linear classifier trained on a few labelled cells.

use crate::rng::Rng;

/// Rows scaled to unit length (cosine geometry).
fn normalized(data: &[f32], n: usize, d: usize) -> Vec<f32> {
    let mut out = data[..n * d].to_vec();
    for row in out.chunks_exact_mut(d) {
        let norm = row.iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-12);
        row.iter_mut().for_each(|v| *v /= norm);
    }
    out
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// Spherical k-means (cosine similarity) with k-means++ seeding.
/// Returns the cluster of each of the `n` rows of `data` (`n * d`).
pub fn kmeans(data: &[f32], n: usize, d: usize, k: usize, iterations: usize, seed: u64) -> Vec<u32> {
    let k = k.clamp(1, n.max(1));
    let x = normalized(data, n, d);
    let row = |i: usize| &x[i * d..(i + 1) * d];
    let mut rng = Rng::new(seed);

    // k-means++ on a sample (seeding over all rows is quadratic-ish).
    let sample: Vec<usize> = if n > 4000 {
        (0..4000).map(|_| rng.below(n)).collect()
    } else {
        (0..n).collect()
    };
    let mut centroids: Vec<f32> = row(sample[rng.below(sample.len())]).to_vec();
    let mut dist = vec![f32::MAX; sample.len()];
    for c in 1..k {
        let last = &centroids[(c - 1) * d..c * d].to_vec();
        for (j, &i) in sample.iter().enumerate() {
            dist[j] = dist[j].min((1.0 - dot(row(i), last)).max(0.0));
        }
        let total: f32 = dist.iter().sum();
        let mut r = rng.f64() as f32 * total;
        let mut pick = sample[0];
        for (j, &i) in sample.iter().enumerate() {
            r -= dist[j];
            pick = i;
            if r <= 0.0 {
                break;
            }
        }
        centroids.extend_from_slice(row(pick));
    }

    let mut labels = vec![0u32; n];
    for _ in 0..iterations {
        let mut changed = false;
        for (i, label) in labels.iter_mut().enumerate() {
            let r = row(i);
            let best = (0..k)
                .max_by(|&a, &b| {
                    dot(r, &centroids[a * d..(a + 1) * d]).total_cmp(&dot(r, &centroids[b * d..(b + 1) * d]))
                })
                .unwrap() as u32;
            changed |= best != *label;
            *label = best;
        }
        let mut sums = vec![0f32; k * d];
        let mut counts = vec![0usize; k];
        for (i, &l) in labels.iter().enumerate() {
            counts[l as usize] += 1;
            sums[l as usize * d..(l as usize + 1) * d]
                .iter_mut()
                .zip(row(i))
                .for_each(|(s, v)| *s += v);
        }
        for c in 0..k {
            if counts[c] == 0 {
                // empty cluster: restart it on a random row
                let i = rng.below(n);
                sums[c * d..(c + 1) * d].copy_from_slice(row(i));
            }
            let s = &mut sums[c * d..(c + 1) * d];
            let norm = s.iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-12);
            s.iter_mut().for_each(|v| *v /= norm);
        }
        centroids = sums;
        if !changed {
            break;
        }
    }
    labels
}

/// Train a softmax (multinomial logistic) classifier on the rows with
/// `labels[i] >= 0`, weighted by `weights[i]`, and predict a class for
/// every row. Features are standardised first. Plain minibatch SGD: a few
/// thousand labelled rows train in well under a second.
pub fn train_and_predict(
    data: &[f32],
    n: usize,
    d: usize,
    labels: &[i32],
    weights: &[f32],
    classes: usize,
    seed: u64,
) -> Vec<u8> {
    let x = normalized(data, n, d);
    // standardise
    let mut mean = vec![0f32; d];
    let mut var = vec![0f32; d];
    for r in x.chunks_exact(d) {
        mean.iter_mut().zip(r).for_each(|(m, v)| *m += v);
    }
    mean.iter_mut().for_each(|m| *m /= n as f32);
    for r in x.chunks_exact(d) {
        var.iter_mut()
            .zip(r)
            .zip(&mean)
            .for_each(|((s, v), m)| *s += (v - m) * (v - m));
    }
    let std: Vec<f32> = var.iter().map(|v| (v / n as f32).sqrt().max(1e-6)).collect();
    let feat = |i: usize, j: usize| (x[i * d + j] - mean[j]) / std[j];

    let train: Vec<usize> = (0..n)
        .filter(|&i| labels[i] >= 0 && (labels[i] as usize) < classes)
        .collect();
    let mut w = vec![0f32; classes * (d + 1)];
    if train.is_empty() {
        return vec![0; n];
    }
    let mut rng = Rng::new(seed);
    let steps = (train.len() * 8).clamp(20_000, 200_000);
    let l2 = 1e-4f32;
    let mut logits = vec![0f32; classes];
    let mut fv = vec![0f32; d];
    for t in 0..steps {
        let lr = 0.05 / (1.0 + t as f32 / 20_000.0);
        let i = train[rng.below(train.len())];
        for (j, f) in fv.iter_mut().enumerate() {
            *f = feat(i, j);
        }
        for (c, l) in logits.iter_mut().enumerate() {
            let wc = &w[c * (d + 1)..(c + 1) * (d + 1)];
            *l = dot(&wc[..d], &fv) + wc[d];
        }
        let max = logits.iter().copied().fold(f32::MIN, f32::max);
        let sum: f32 = logits
            .iter_mut()
            .map(|l| {
                *l = (*l - max).exp();
                *l
            })
            .sum();
        let y = labels[i] as usize;
        let sw = weights.get(i).copied().unwrap_or(1.0);
        for c in 0..classes {
            let g = (logits[c] / sum - if c == y { 1.0 } else { 0.0 }) * sw;
            let wc = &mut w[c * (d + 1)..(c + 1) * (d + 1)];
            for j in 0..d {
                wc[j] -= lr * (g * fv[j] + l2 * wc[j]);
            }
            wc[d] -= lr * g;
        }
    }
    (0..n)
        .map(|i| {
            (0..classes)
                .map(|c| {
                    let wc = &w[c * (d + 1)..(c + 1) * (d + 1)];
                    (0..d).map(|j| wc[j] * feat(i, j)).sum::<f32>() + wc[d]
                })
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .map_or(0, |(c, _)| c as u8)
        })
        .collect()
}

/// How unusual each row is: cosine distance to the nearest of `k` fine
/// k-means centroids. Rare patterns (stray letters, symbols, line crossings)
/// lie far from every centroid; common terrain lies close to one.
pub fn atypicality(data: &[f32], n: usize, d: usize, k: usize, seed: u64) -> Vec<f32> {
    if n == 0 {
        return Vec::new();
    }
    let labels = kmeans(data, n, d, k, 20, seed);
    let x = normalized(data, n, d);
    let k = labels.iter().map(|&l| l as usize + 1).max().unwrap_or(1);
    let mut centroids = vec![0f32; k * d];
    for (i, &l) in labels.iter().enumerate() {
        centroids[l as usize * d..(l as usize + 1) * d]
            .iter_mut()
            .zip(&x[i * d..(i + 1) * d])
            .for_each(|(c, v)| *c += v);
    }
    let centroids = normalized(&centroids, k, d);
    (0..n)
        .map(|i| {
            let r = &x[i * d..(i + 1) * d];
            let best = (0..k)
                .map(|c| dot(r, &centroids[c * d..(c + 1) * d]))
                .fold(f32::MIN, f32::max);
            (1.0 - best).max(0.0)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Three noisy directions in 16-d.
    fn blobs(n_per: usize) -> (Vec<f32>, Vec<i32>) {
        let mut rng = Rng::new(1);
        let mut data = Vec::new();
        let mut truth = Vec::new();
        for c in 0..3 {
            for _ in 0..n_per {
                for j in 0..16 {
                    let base = if j % 3 == c { 1.0 } else { 0.0 };
                    data.push(base + (rng.f64() as f32 - 0.5) * 0.6);
                }
                truth.push(c as i32);
            }
        }
        (data, truth)
    }

    #[test]
    fn kmeans_separates_blobs() {
        let (data, truth) = blobs(200);
        let labels = kmeans(&data, 600, 16, 3, 30, 4);
        // every true group maps to a single cluster
        for c in 0..3 {
            let first = labels[truth.iter().position(|&t| t == c).unwrap()];
            let same = (0..600).filter(|&i| truth[i] == c && labels[i] == first).count();
            assert!(same >= 195, "group {c}: {same}/200 in one cluster");
        }
    }

    #[test]
    fn probe_generalises_from_few_labels() {
        let (data, truth) = blobs(200);
        // label only 5 rows per class
        let labels: Vec<i32> = (0..600).map(|i| if i % 200 < 5 { truth[i] } else { -1 }).collect();
        let pred = train_and_predict(&data, 600, 16, &labels, &vec![1.0; 600], 3, 2);
        let correct = (0..600).filter(|&i| pred[i] as i32 == truth[i]).count();
        assert!(correct >= 580, "{correct}/600 correct");
    }

    #[test]
    fn outliers_are_atypical() {
        // Two tight blobs plus one point between them.
        let mut rng = Rng::new(3);
        let mut data = Vec::new();
        for i in 0..200 {
            let base = if i % 2 == 0 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
            data.extend(base.iter().map(|v| v + rng.f64() as f32 * 0.05));
        }
        data.extend([0.3, 0.3, 1.0]);
        let a = atypicality(&data, 201, 3, 2, 1);
        let max_blob = a[..200].iter().cloned().fold(0.0, f32::max);
        assert!(a[200] > max_blob * 3.0, "outlier {} vs blob max {}", a[200], max_blob);
    }
}
