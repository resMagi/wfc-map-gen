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
  After placement a chunk is just many normal cells, so neighbours still fit exactly. A chunk is only placed where the
  template surroundings of its source also fit what is already generated around it; otherwise it is shrunk, down to a
  single cell. A placed chunk also continues its source one cell outward: the open cells around it may only take the
  class the template has next to the source. So a chunk border only becomes the edge of a forest or range where the
  template has that edge as well; chunks planted by the density control are kept to 2x2 nuclei for the same reason.
  That way the edges of forests and ranges come from edges in the template instead of rectangle borders.
- **Backtracking and local resets**: contradictions are undone chronologically; if that stalls, a region around the
  conflict is reset and solved again.
- **Magic reroll brush**: paint over a finished map to regenerate just that area, keeping everything else.
- **Use drawing** toggle: generate freely without the drawn constraints, without clearing them.
- **Your own template map**: load a map image (parchment style: light paper, teal water, ink drawings). It is split into
  cells and classified automatically; lettering, roads and symbols on open land are detected and marked so they are never
  copied. A template editor lets you repaint classes and mark or unmark lettering by hand, then relearn.
- **AI classification, in the browser**: for maps in any colour scheme. *Analyse with AI* computes DINOv2-small image
  features for the whole map and groups similar-looking parts (k-means); a PP-OCR text detector finds lettering. Each
  group gets a suggested label (terrain, *Lettering* or *Lines & symbols*) that you can change with one click. The
  suggestions don't depend on a colour scheme: text from the detector, water as the clearly bluer part of the map
  (groups that are half water are the coastline), drawings by their amount of ink relative to the plain land, forest
  by green ink (a group mixing trees and mountains is split), lakes as small enclosed water. Hover a group for the
  reason. The most unusual cells of every terrain (many pixels in colours that are rare in their group or
  on the whole map: stray letters, dotted lines, symbols) are not copied either; *Skip unusual* sets the share. Paint a
  few strokes where it is wrong and *Learn from my strokes* trains a small classifier on the image features and relabels
  the whole map. Lettering and lines are never copied; their terrain is taken from the surroundings. *Areas* finds
  forests, hills and mountain ranges as areas rather than single symbols: where cells with ink of their own are dense,
  everything up to the outer edge belongs to the area (paper between trees, small enclosed holes, lettering), and the
  area grows over the surrounding shading as long as its colour still differs from plain land, so edges stay soft.
  Thin lines (rivers, roads, borders) and stray symbols stay below the density and are not copied. The result is used for generating right away; later edits are
  applied when you go back to the map or press Generate. Nothing is
  uploaded: the models run in a Web Worker with onnxruntime-web; the image model (25 MB) is downloaded once from
  Hugging Face and cached.
- **Rendering in the template's art style** (no diffusion): every output cell is filled with pixels from a template cell
  of the same class neighbourhood, preferring the cell the solver actually copied, joined along minimum-error seams
  (image quilting). Drawn terrain keeps continuing one source where it fits about as well, so forests and ranges stay
  whole. *Even out tones* then pulls each block's paper tone towards its surroundings (per class, ink and shading
  moved less, coastlines untouched), so the quilt does not show as light and dark tiles. Ink drawings are never
  mirrored. Exports at full template resolution.
- **Density control**: the area share of each terrain (forest, hills, mountains, lakes, plains) is pulled towards the
  template's, early and throughout the run; under-represented terrain is seeded in open territory and grows from there.
  Template vs. map shares are shown live, and each target can be overridden (the others make room); the template only
  has so much material, so a share far above its own is not always reached.
- **Regional budgets**: the map is split into blocks with their own targets, so terrain is concentrated the way it is
  in the template (most areas without mountains, a few dense ones) instead of sprinkled evenly. Where the dense blocks
  go is decided by noise: a ridged field for mountains and hills, which lines them up into ranges, plain patches for
  forests and lakes. A class is only planned where the drawing allows it. Lagging blocks grow existing ranges first
  before planting new ones. The plan can be overlaid on the map.
- **Shapes from the template**: image templates use 3x3 patterns by default. They remember how the template's coasts,
  forests and ranges bend; 2x2 patterns only know straight edges and give boxy areas (pattern size 2 is still available
  and much faster, about 0.1 s instead of 2-3 s per map).
- **Mirroring under control**: rotated/mirrored variants of the template *layout* can be learned for more variety (off by
  default), but rendered drawings and lettering always keep their orientation.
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
  ml.rs       k-means and a linear classifier for the AI analysis
web/    Vite + React + TypeScript
  wfc.worker.ts   runs the WASM solver in a Web Worker, streams progress
  analyse.worker.ts  DINOv2 features + text detector (onnxruntime-web), clustering, training
  analysis.ts     clusters/labels/text -> class grid and exclusion flags
  constraints.ts  drawing layer -> per-cell allowed classes
  render.ts       canvas rendering, symbols, overlays
  density.ts      template/map area shares
  TemplateEditor.tsx  class and lettering editor for image templates
```

The whole app is static: it can be hosted on any static host (GitHub Pages, Cloudflare Pages, Netlify) without a
backend. `npm run build` writes it to `web/dist`.

The solver works on a **semantic grid** (open sea, shallow water, beach, grassland, forest, hills, mountains). Rules come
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
6. ~~AI classification for any map style (DINOv2 groups, text detector, learning from strokes)~~
7. Softer chunk edges, sub-cell coastlines, brightness matching between patches
8. Rivers as path constraints, label layer with generated names, magic brush with new constraints

## Acknowledgments

- [Maxim Gumin](https://github.com/mxgmn/WaveFunctionCollapse): the original WFC algorithm
- Paul Merrell: model synthesis and modifying in blocks
- [Boris the Brave](https://www.boristhebrave.com/): DeBroglie and many WFC write-ups
- [DINOv2](https://github.com/facebookresearch/dinov2) (Apache-2.0), ONNX export by
  [Xenova/dinov2-small](https://huggingface.co/Xenova/dinov2-small)
- [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) PP-OCRv3 text detector (Apache-2.0), ONNX conversion from
  [RapidOCR](https://github.com/RapidAI/RapidOCR); shipped in `web/public/models/`
- Few-shot map segmentation with foundation-model features follows
  [Few-Shot Segmentation of Historical Maps via Linear Probing of Vision Foundation Models](https://arxiv.org/abs/2506.21826)

## License

[MIT](LICENSE)
