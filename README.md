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
- **Your own template map**: load a map image (parchment style: light paper, teal water, ink drawings). It is split into
  cells and classified automatically; lettering, roads and symbols on open land are detected and marked so they are never
  copied. A template editor lets you repaint classes and mark or unmark lettering by hand, then relearn.
- **Rendering in the template's art style** (no diffusion): every output cell is filled with pixels from a template cell
  of the same class neighbourhood, preferring the cell the solver actually copied, joined along minimum-error seams
  (image quilting). Ink drawings are never mirrored. Exports at full template resolution.
- **Density control**: the area share of each terrain (forest, hills, mountains, lakes, plains) is pulled towards the
  template's, early and throughout the run; under-represented terrain is seeded in open territory and grows from there.
  Template vs. map shares are shown live.
- **Regional budgets**: the map is split into blocks with their own targets, so terrain is concentrated the way it is
  in the template (most areas without mountains, a few dense ones) instead of sprinkled evenly. Where the dense blocks
  go is decided by noise: a ridged field for mountains and hills, which lines them up into ranges, plain patches for
  forests and lakes. A class is only planned where the drawing allows it. Lagging blocks grow existing ranges first
  before planting new ones. The plan can be overlaid on the map.
- **Mirroring under control**: rotated/mirrored variants of the template *layout* can be learned for more variety (on by
  default for image templates), but rendered drawings and lettering always keep their orientation.
- Deterministic: the same seed and settings give the same map.

## Architecture

```
core/   Rust crate (wfc-core), compiled to WebAssembly with wasm-pack
  model.rs    NxN overlapping patterns, frequencies, adjacency, source positions
  solver.rs   wave (bitsets), incremental propagation, chunk collapse,
              backtracking, local reset / regenerate
  terrain.rs  terrain classes, built-in noise template, random land masks
  classify.rs map image -> class grid + lettering/ink flags
  synth.rs    texture-by-numbers renderer (template patches, min-error seams)
  regions.rs  regional density budgets (quantile-mapped block targets, ridge/patch fields)
web/    Vite + React + TypeScript
  wfc.worker.ts   runs the WASM solver in a Web Worker, streams progress
  constraints.ts  drawing layer -> per-cell allowed classes
  render.ts       canvas rendering, symbols, overlays
  density.ts      template/map area shares
  TemplateEditor.tsx  class and lettering editor for image templates
```

The solver works on a **semantic grid** (deep/shallow water, beach, grassland, forest, hills, mountains). Rules come
either from the built-in noise terrain or from a classified map image; the image's pixels are then used to render the
result. No template images are shipped with the repository: use a map you have the rights to.

## Development

Requirements: Rust 1.97 with the `wasm32-unknown-unknown` target (pinned in `rust-toolchain.toml`),
[`wasm-pack`](https://github.com/rustwasm/wasm-pack), Node.js 22. Pick one way to get them:

```bash
# Nix (flakes): Rust from rust-toolchain.toml, wasm-pack, Node.js
nix develop

# mise: installs Rust (via rustup), Node.js and wasm-pack
mise install

# or by hand
rustup show          # installs the toolchain and target from rust-toolchain.toml
cargo install wasm-pack
```

Then:

```bash
cd web
npm install
npm run dev        # builds the WASM package, then starts Vite
npm run build      # production build into web/dist
npm test           # front-end unit tests

cd ../core
cargo test --release                       # solver tests
cargo test --release -- --ignored --nocapture   # benchmark
```

With mise the same steps are tasks: `mise run dev`, `mise run build`, `mise run test`, `mise run lint`.

## Roadmap

1. ~~Rust/WASM core with chunk collapse, backtracking, regenerate~~
2. ~~Web app with drawing tools and random maps~~
3. ~~Template upload with automatic classification and editor~~
4. ~~Render with image patches from the template instead of flat colours~~
5. ~~Regional density budgets (mountain ranges instead of scattered peaks)~~
6. Softer chunk edges, sub-cell coastlines, brightness matching between patches
7. Rivers as path constraints, label layer with generated names, magic brush with new constraints

## Acknowledgments

- [Maxim Gumin](https://github.com/mxgmn/WaveFunctionCollapse): the original WFC algorithm
- Paul Merrell: model synthesis and modifying in blocks
- [Boris the Brave](https://www.boristhebrave.com/): DeBroglie and many WFC write-ups

## License

[MIT](LICENSE)
