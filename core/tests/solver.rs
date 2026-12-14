use std::rc::Rc;
use std::time::Instant;

use wfc_core::model::Model;
use wfc_core::solver::{Params, Solver, Status};
use wfc_core::terrain::{self, BEACH, FOREST, GRASS, HILLS, LAND_MASK, MOUNTAIN, WATER_MASK};

fn model(n: usize) -> Rc<Model> {
    let sample = terrain::sample_map(96, 96, 7);
    Rc::new(Model::from_sample(&sample, 96, 96, n, false, 1).unwrap())
}

fn solve(s: &mut Solver) {
    s.reset().unwrap();
    let mut guard = 0;
    while s.run(1000) == Status::Running {
        guard += 1;
        assert!(guard < 1000, "solver did not finish");
    }
}

#[test]
fn unconstrained_run_completes_consistently() {
    let m = model(3);
    let params = Params {
        chunk_max: 1,
        ..Params::default()
    };
    let mut s = Solver::new(m, 48, 32, 1, params);
    s.set_constraints(&vec![0; 48 * 32]).unwrap();
    solve(&mut s);
    assert_eq!(s.status(), Status::Done);
    assert!(s.is_consistent());
    assert!(s.classes().iter().all(|&c| c < 7));
}

#[test]
fn chunk_collapse_is_used_and_consistent() {
    let m = model(3);
    let mut s = Solver::new(m, 64, 48, 2, Params::default());
    s.set_constraints(&vec![0; 64 * 48]).unwrap();
    solve(&mut s);
    assert_eq!(s.status(), Status::Done);
    assert!(s.is_consistent());
    assert!(s.stats.chunks > 0);
    assert!(s.stats.chunk_cells > s.stats.single_cells, "{:?}", s.stats);
}

#[test]
fn island_mask_gives_closed_island() {
    let (w, h) = (64, 48);
    let m = model(3);
    // ellipse of land, water elsewhere, 1-cell free band at the coast
    let mut allowed = vec![0u32; w * h];
    for y in 0..h {
        for x in 0..w {
            let dx = (x as f64 - 32.0) / 20.0;
            let dy = (y as f64 - 24.0) / 14.0;
            let d = (dx * dx + dy * dy).sqrt();
            allowed[x + y * w] = if d < 0.92 {
                LAND_MASK
            } else if d > 1.08 {
                WATER_MASK
            } else {
                0
            };
        }
    }
    let mut s = Solver::new(m, w, h, 3, Params::default());
    s.set_constraints(&allowed).unwrap();
    solve(&mut s);
    assert_eq!(s.status(), Status::Done);
    assert!(s.is_consistent());
    let classes = s.classes();
    for i in 0..w * h {
        let class_bit = 1u32 << classes[i];
        if allowed[i] != 0 {
            assert!(allowed[i] & class_bit != 0, "cell {i} violates its constraint");
        }
    }
    // land never touches the map border -> island is closed
    for i in 0..w * h {
        let (x, y) = (i % w, i / w);
        if x == 0 || y == 0 || x == w - 1 || y == h - 1 {
            assert!(WATER_MASK & (1 << classes[i]) != 0);
        }
    }
}

#[test]
fn regenerate_keeps_outside_cells() {
    let (w, h) = (48, 32);
    let m = model(3);
    let mut s = Solver::new(m, w, h, 4, Params::default());
    s.set_constraints(&vec![0; w * h]).unwrap();
    solve(&mut s);
    let before = s.classes();
    let mut mask = vec![0u8; w * h];
    for y in 10..20 {
        for x in 15..30 {
            mask[x + y * w] = 1;
        }
    }
    s.regenerate(&mask);
    while s.run(1000) == Status::Running {}
    assert_eq!(s.status(), Status::Done);
    assert!(s.is_consistent());
    let after = s.classes();
    // everything well outside the (possibly grown) region is untouched
    for y in 0..h {
        for x in 0..w {
            if !(5..25).contains(&y) || !(10..35).contains(&x) {
                assert_eq!(before[x + y * w], after[x + y * w]);
            }
        }
    }
}

#[test]
fn source_map_matches_classes() {
    let m = model(3);
    let mut s = Solver::new(Rc::clone(&m), 48, 32, 5, Params::default());
    s.set_constraints(&vec![0; 48 * 32]).unwrap();
    solve(&mut s);
    let sample = terrain::sample_map(96, 96, 7);
    let classes = s.classes();
    for (cell, &pos) in s.source_map().iter().enumerate() {
        assert!(pos >= 0);
        let (sx, sy) = (pos as usize % m.src_w, pos as usize / m.src_w);
        assert_eq!(sample[sx + sy * 96], classes[cell], "cell {cell}");
    }
}

#[test]
fn density_control_moves_shares_towards_targets() {
    let m = model(3);
    let (w, h) = (64, 48);
    // ask for far more mountains than the template has
    let mut targets = vec![-1.0; 7];
    targets[BEACH as usize] = 0.05;
    targets[GRASS as usize] = 0.3;
    targets[FOREST as usize] = 0.25;
    targets[HILLS as usize] = 0.15;
    targets[MOUNTAIN as usize] = 0.25;
    let mountain_share = |strength: f64| {
        let mut s = Solver::new(
            Rc::clone(&m),
            w,
            h,
            8,
            Params {
                density_strength: strength,
                ..Params::default()
            },
        );
        s.set_constraints(&vec![LAND_MASK; w * h]).unwrap();
        s.set_class_targets(&targets);
        solve(&mut s);
        assert_eq!(s.status(), Status::Done);
        assert!(s.is_consistent());
        let cl = s.classes();
        let hist: Vec<usize> = (0..7).map(|c| cl.iter().filter(|&&x| x == c).count()).collect();
        eprintln!("strength {strength}: hist {hist:?} {:?}", s.stats);
        s.classes().iter().filter(|&&c| c == MOUNTAIN).count() as f64 / (w * h) as f64
    };
    let off = mountain_share(0.0);
    let on = mountain_share(2.0);
    assert!(on > off * 2.0 && on > 0.1, "mountain share {off:.3} -> {on:.3}");
}

#[test]
fn same_seed_same_map() {
    let m = model(3);
    let mut a = Solver::new(Rc::clone(&m), 40, 30, 11, Params::default());
    let mut b = Solver::new(m, 40, 30, 11, Params::default());
    for s in [&mut a, &mut b] {
        s.set_constraints(&vec![0; 40 * 30]).unwrap();
        solve(s);
    }
    assert_eq!(a.classes(), b.classes());
}

#[test]
#[ignore]
fn bench_large_map() {
    for n in [2, 3] {
        let t = Instant::now();
        let m = model(n);
        println!("N={n}: {} patterns, model {:?}", m.p, t.elapsed());
        for chunk_max in [1, 6] {
            let (w, h) = (160, 100);
            let mask = terrain::land_mask(w, h, 5, 0.4);
            let allowed: Vec<u32> = (0..w * h)
                .map(|i| {
                    let (x, y) = (i % w, i / w);
                    let near_coast = (x.saturating_sub(1)..(x + 2).min(w))
                        .any(|xx| (y.saturating_sub(1)..(y + 2).min(h)).any(|yy| mask[xx + yy * w] != mask[i]));
                    if near_coast {
                        0
                    } else if mask[i] == 1 {
                        LAND_MASK
                    } else {
                        WATER_MASK
                    }
                })
                .collect();
            let t = Instant::now();
            let params = Params {
                chunk_max,
                ..Params::default()
            };
            let mut s = Solver::new(Rc::clone(&m), w, h, 9, params);
            s.set_constraints(&allowed).unwrap();
            s.reset().unwrap();
            let setup = t.elapsed();
            while s.run(1000) == Status::Running {}
            println!(
                "  chunk_max={chunk_max}: setup {setup:?}, total {:?}, {:?}, consistent={}",
                t.elapsed(),
                s.stats,
                s.is_consistent()
            );
        }
    }
}

#[test]
fn regional_budgets_put_mountains_where_planned() {
    let m = model(3);
    let (w, h) = (96, 64);
    let mut targets = vec![-1.0; 7];
    targets[GRASS as usize] = 0.6;
    targets[FOREST as usize] = 0.2;
    targets[HILLS as usize] = 0.05;
    targets[MOUNTAIN as usize] = 0.15;
    let run = |region_size: usize| {
        let params = Params {
            density_strength: 2.0,
            region_size: 8,
            ..Params::default()
        };
        let mut s = Solver::new(Rc::clone(&m), w, h, 5, params);
        s.set_constraints(&vec![LAND_MASK; w * h]).unwrap();
        s.set_class_targets(&targets);
        s.reset().unwrap();
        let (plan, bw, bh) = s.region_targets();
        assert_eq!((bw, bh), (12, 8));
        let plan = plan.to_vec();
        // Same plan (same seed), then solve with or without using it.
        s.params_mut().region_size = region_size;
        if region_size == 0 {
            s.reset().unwrap();
        }
        while s.run(1000) == Status::Running {}
        assert_eq!(s.status(), Status::Done);
        assert!(s.is_consistent());
        let planned = |i: usize| plan[((i % w) / 8 + (i / w) / 8 * bw) * 7 + MOUNTAIN as usize] > 0.15;
        let area = (0..w * h).filter(|&i| planned(i)).count() as f64 / (w * h) as f64;
        let cl = s.classes();
        let total = cl.iter().filter(|&&c| c == MOUNTAIN).count();
        let inside = cl
            .iter()
            .enumerate()
            .filter(|&(i, &c)| c == MOUNTAIN && planned(i))
            .count();
        assert!(total > 100, "only {total} mountain cells");
        // enrichment: share of mountains in planned blocks / their share of the area
        inside as f64 / total as f64 / area
    };
    let (off, on) = (run(0), run(8));
    eprintln!("mountain enrichment in planned blocks: without regions {off:.2}, with {on:.2}");
    assert!(
        on > 1.8 && on > off * 1.5,
        "enrichment without regions {off:.2}, with {on:.2}"
    );
}
