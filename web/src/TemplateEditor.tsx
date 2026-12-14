import { useEffect, useRef, useState } from "react";
import {
  CLUSTER_COLORS,
  Excluded,
  LABEL_NAMES,
  LETTERING,
  LINES,
  USABLE,
  type Analysis,
} from "./analysis";
import { stampLine, type Point } from "./constraints";
import { CLASS_COLORS, CLASS_NAMES, NUM_CLASSES } from "./terrain";

type EditTool = { kind: "class"; cls: number } | { kind: "mark"; label: number } | { kind: "unmark" };
type Overlay = "classes" | "clusters" | "text" | "none";

export interface AiState {
  analysis: Analysis | null;
  /** Label per cluster. */
  mapping: number[];
  /** Why each cluster got its suggested label. */
  reasons: string[];
  /** Share of the most unusual cells per class that is not copied. */
  skipUnusual: number;
  /** Radius (cells) for finding forests and mountain ranges as areas, 0 = off. */
  smoothAreas: number;
  /** Whether a classifier trained on strokes decides the labels. */
  learned: boolean;
  progress: { stage: string; done: number; total: number } | null;
  error: string | null;
}

interface Props {
  image: ImageBitmap;
  width: number;
  height: number;
  /** Edited in place. */
  classes: Uint8Array;
  /** Edited in place. */
  excluded: Uint8Array;
  /** Label per cell the user painted (NO_STROKE = none). Edited in place. */
  strokes: Uint8Array;
  dirty: boolean;
  ai: AiState;
  onEdit: () => void;
  onApply: () => void;
  onAnalyse: () => void;
  onMapping: (cluster: number, label: number) => void;
  onLearn: () => void;
  onForget: () => void;
  onSkipUnusual: (skip: number) => void;
  onSmoothAreas: (r: number) => void;
}

/**
 * Shows the template image with its classification on top. Classes can be
 * repainted, and lettering marked so it is never copied into a result.
 */
export default function TemplateEditor(props: Props) {
  const { image, width, height, classes, excluded, strokes, ai } = props;
  const analysis = ai.analysis;
  const [tool, setTool] = useState<EditTool>({ kind: "mark", label: LETTERING });
  const [brush, setBrush] = useState(2);
  const [opacity, setOpacity] = useState(0.45);
  const [overlay, setOverlay] = useState<Overlay>("classes");
  const [highlight, setHighlight] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const last = useRef<Point | null>(null);
  const scratch = useRef<Uint8Array | null>(null);

  const cell = Math.max(2, Math.min(8, Math.floor(1100 / width)));

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    c.width = width * cell;
    c.height = height * cell;
    const g = c.getContext("2d")!;
    g.imageSmoothingEnabled = true;
    g.drawImage(image, 0, 0, c.width, c.height);

    const layer = new ImageData(width, height);
    const d = layer.data;
    const a = Math.round(opacity * 255);
    for (let i = 0; i < width * height; i++) {
      if (overlay === "clusters" && analysis) {
        const k = analysis.clusters[i];
        if (highlight === null) d.set([...CLUSTER_COLORS[k % CLUSTER_COLORS.length], a], i * 4);
        else if (k === highlight) d.set([255, 0, 200, 200], i * 4);
      } else if (overlay === "text" && analysis) {
        d.set([220, 20, 20, Math.round(Math.min(1, analysis.text[i] * 4) * 220)], i * 4);
      } else if (excluded[i] === Excluded.Lettering) {
        d.set(strokes[i] === LINES ? [40, 40, 220, 170] : [200, 30, 30, 170], i * 4);
      } else if (overlay === "classes") {
        const [r, gr, b] = CLASS_COLORS[classes[i]] ?? [0, 0, 0];
        d.set([r, gr, b, a], i * 4);
      }
    }
    const o = new OffscreenCanvas(width, height);
    o.getContext("2d")!.putImageData(layer, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(o, 0, 0, c.width, c.height);
  }, [image, width, height, classes, excluded, strokes, cell, opacity, overlay, highlight, analysis, version]);

  const toCell = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * width, y: ((e.clientY - r.top) / r.height) * height };
  };

  const stroke = (p: Point) => {
    const prev = last.current ?? p;
    last.current = p;
    // Stamp into a scratch mask, then apply it to the grids.
    const mask = (scratch.current ??= new Uint8Array(width * height));
    mask.fill(0);
    stampLine(mask, { width, height }, prev, p, brush, 1);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      if (tool.kind === "class") {
        classes[i] = tool.cls;
        strokes[i] = tool.cls;
        if (excluded[i] === Excluded.Lettering) excluded[i] = Excluded.NoMirror;
      } else if (tool.kind === "mark") {
        excluded[i] = Excluded.Lettering;
        strokes[i] = tool.label;
      } else {
        // Unmarked cells may still hold ink: keep them unmirrored to be safe.
        excluded[i] = Excluded.NoMirror;
        strokes[i] = USABLE;
      }
    }
    setVersion((v) => v + 1);
    props.onEdit();
  };

  const counts = new Array(NUM_CLASSES).fill(0);
  let marked = 0;
  let painted = 0;
  for (let i = 0; i < width * height; i++) {
    counts[classes[i]]++;
    if (excluded[i] === Excluded.Lettering) marked++;
    if (strokes[i] < LABEL_NAMES.length || strokes[i] === USABLE) painted++;
  }
  const clusterSize = analysis ? new Array<number>(analysis.clusterCount).fill(0) : [];
  if (analysis) for (const k of analysis.clusters) clusterSize[k]++;
  const p = ai.progress;

  return (
    <div className="editor">
      <div className="editor-tools">
        <div className="tools wide">
          <button
            className={tool.kind === "mark" && tool.label === LETTERING ? "active" : ""}
            title="Mark lettering: these cells are never copied into a generated map"
            onClick={() => setTool({ kind: "mark", label: LETTERING })}
          >
            Mark lettering
          </button>
          <button
            className={tool.kind === "mark" && tool.label === LINES ? "active" : ""}
            title="Mark roads, borders and symbols: these cells are never copied into a generated map"
            onClick={() => setTool({ kind: "mark", label: LINES })}
          >
            Mark lines
          </button>
          <button
            className={tool.kind === "unmark" ? "active" : ""}
            title="Make cells usable again"
            onClick={() => setTool({ kind: "unmark" })}
          >
            Unmark
          </button>
          {CLASS_NAMES.map((name, c) => (
            <button
              key={name}
              className={`swatch ${tool.kind === "class" && tool.cls === c ? "active" : ""}`}
              title={`Paint class: ${name}`}
              onClick={() => setTool({ kind: "class", cls: c })}
            >
              <i style={{ background: `rgb(${CLASS_COLORS[c].join(",")})` }} />
              {name}
            </button>
          ))}
        </div>
        <label className="slider inline">
          <span>
            Brush <b>{brush}</b>
          </span>
          <input type="range" min={1} max={10} value={brush} onChange={(e) => setBrush(Number(e.target.value))} />
        </label>
        <label className="slider inline">
          <span>
            Overlay <b>{Math.round(opacity * 100)}%</b>
          </span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
          />
        </label>
        <label className="check">
          Overlay{" "}
          <select value={overlay} onChange={(e) => setOverlay(e.target.value as Overlay)}>
            <option value="classes">Classes</option>
            <option value="clusters" disabled={!analysis}>
              AI groups
            </option>
            <option value="text" disabled={!analysis}>
              Detected text
            </option>
            <option value="none">Lettering only</option>
          </select>
        </label>
        <button
          className="primary"
          disabled={!props.dirty}
          onClick={props.onApply}
          title="Rebuild the generator's rules from these classes. Happens by itself after an analysis, when you go back to the map or press Generate"
        >
          {props.dirty ? "Use for generating" : "In use for generating"}
        </button>
      </div>
      <div className="ai">
        <button className="primary" disabled={!!p} onClick={props.onAnalyse}>
          {analysis ? "Analyse again" : "Analyse with AI"}
        </button>
        {p ? (
          <span className="muted">
            {p.stage}
            {p.total > 0 &&
              (p.stage.startsWith("Downloading")
                ? ` ${(p.done / 1e6).toFixed(1)} / ${(p.total / 1e6).toFixed(1)} MB`
                : ` ${p.done} / ${p.total}`)}
            …
          </span>
        ) : analysis ? (
          <>
            <button
              disabled={painted === 0}
              title="Train a classifier on your strokes (class brushes, lettering and lines) and relabel the whole map"
              onClick={props.onLearn}
            >
              Learn from my strokes{painted > 0 ? ` (${painted} cells)` : ""}
            </button>
            {ai.learned && <button onClick={props.onForget}>Back to groups</button>}
            <label
              className="slider inline"
              title="The most unusual-looking cells of every terrain are never copied: stray letters, symbols, line crossings, misclassified bits"
            >
              <span>
                Skip unusual <b>{Math.round(ai.skipUnusual * 100)}%</b>
              </span>
              <input
                type="range"
                min={0}
                max={0.4}
                step={0.02}
                value={ai.skipUnusual}
                onChange={(e) => props.onSkipUnusual(Number(e.target.value))}
              />
            </label>
            <label
              className="slider inline"
              title="Find forests, hills and mountain ranges as areas: where their symbols are dense, everything up to the outer edge belongs to the area (paper, small holes, lettering, the shading around it). Bigger = coarser areas. 0 = classify cell by cell"
            >
              <span>
                Areas <b>{ai.smoothAreas}</b>
              </span>
              <input
                type="range"
                min={0}
                max={8}
                step={1}
                value={ai.smoothAreas}
                onChange={(e) => props.onSmoothAreas(Number(e.target.value))}
              />
            </label>
          </>
        ) : (
          <span className="muted">
            Groups similar-looking parts of the map and finds text, all in your browser. The first run downloads a 25
            MB model.
          </span>
        )}
        {ai.error && <span className="error-text">{ai.error}</span>}
      </div>
      {analysis && !ai.learned && (
        <div className="clusters">
          {clusterSize.map((size, k) => (
            <label
              key={k}
              className={`cluster ${highlight === k ? "active" : ""}`}
              title={ai.reasons[k] ? `Suggested ${ai.reasons[k]}` : undefined}
              onMouseEnter={() => {
                setHighlight(k);
                setOverlay("clusters");
              }}
              onMouseLeave={() => setHighlight(null)}
            >
              <i style={{ background: `rgb(${CLUSTER_COLORS[k % CLUSTER_COLORS.length].join(",")})` }} />
              <span>{((size / (width * height)) * 100).toFixed(1)}%</span>
              <select value={ai.mapping[k]} onChange={(e) => props.onMapping(k, Number(e.target.value))}>
                {LABEL_NAMES.map((n, l) => (
                  <option key={n} value={l}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      )}
      <p className="muted help">
        {width}×{height} cells · {marked} not copied (lettering, lines) ·{" "}
        {CLASS_NAMES.map((n, c) => `${n} ${((counts[c] / (width * height)) * 100).toFixed(1)}%`).join(" · ")}
      </p>
      <div className="canvas-wrap">
        <canvas
          ref={canvasRef}
          className="map template-view"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            last.current = null;
            stroke(toCell(e));
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) stroke(toCell(e));
          }}
          onPointerUp={() => (last.current = null)}
        />
      </div>
    </div>
  );
}
