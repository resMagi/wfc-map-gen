# WFC Fantasy Map Generator

A fantasy map generator built on **Wave Function Collapse**. Draw a rough island outline (or roll a random one), and the
generator fills it with terrain whose local structure is learned from a template map.

![Generated island](docs/screenshot.png)

Started as a TypeScript learning project; now a Rust/WebAssembly core with a React front end.

## Features

- **Draw before generating**: island/lake outline tools (any freehand ring is closed automatically and filled), brushes for
  land, water, mountains and forest, an eraser.
- **Closed coastlines by construction**: the drawing becomes hard per-cell constraints for the solver. A configurable
  *coast freedom* band around painted edges lets WFC shape a natural coastline instead of copying the pixel edge.
- **Random maps** from a noise land mask.
- **Variable-size chunk collapse**: instead of collapsing one cell at a time, the solver copies whole rectangles from the
  template (size up to *max chunk size*, varied by *size noise*, steered away from reused template areas by *copy penalty*).
  After placement a chunk is just many normal cells, so neighbours still fit exactly. A chunk that doesn't fit is shrunk
  down to a single cell.
- **Backtracking and local resets**: contradictions are undone chronologically; if that stalls, a region around the
  conflict is reset and solved again.
- **Magic reroll brush**: paint over a finished map to regenerate just that area, keeping everything else.
- **No mirroring**: patterns are learned without rotation/reflection by default (mountain shading, lettering).
- Deterministic: the same seed and settings give the same map.

## Architecture

```
core/   Rust crate (wfc-core), compiled to WebAssembly with wasm-pack
  model.rs    NxN overlapping patterns, frequencies, adjacency, source positions
  solver.rs   wave (bitsets), incremental propagation, chunk collapse,
              backtracking, local reset / regenerate
  terrain.rs  terrain classes, built-in noise template, random land masks
web/    Vite + React + TypeScript
  wfc.worker.ts   runs the WASM solver in a Web Worker, streams progress
  constraints.ts  drawing layer -> per-cell allowed classes
  render.ts       canvas rendering, symbols, overlays
```

The solver works on a **semantic grid** (deep/shallow water, beach, grassland, forest, hills, mountains). The template
is currently a built-in noise terrain; uploading a real map and classifying it into the same classes is the next phase.

## Development

Requirements: Rust (with the `wasm32-unknown-unknown` target), [`wasm-pack`](https://rustwasm.github.io/wasm-pack/),
Node.js 20+.

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack

cd web
npm install
npm run dev        # builds the WASM package, then starts Vite
npm run build      # production build into web/dist
npm test           # front-end unit tests

cd ../core
cargo test --release                       # solver tests
cargo test --release -- --ignored --nocapture   # benchmark
```

## Roadmap

1. ~~Rust/WASM core with chunk collapse, backtracking, regenerate~~
2. ~~Web app with drawing tools and random maps~~
3. Template upload: colour clustering + manual class assignment
4. Render with image patches from the template instead of flat colours
5. Rivers as path constraints, label layer with generated names, magic brush with new constraints

## Acknowledgments

- [Maxim Gumin](https://github.com/mxgmn/WaveFunctionCollapse): the original WFC algorithm
- Paul Merrell: model synthesis and modifying in blocks
- [Boris the Brave](https://www.boristhebrave.com/): DeBroglie and many WFC write-ups

## License

[MIT](LICENSE)
