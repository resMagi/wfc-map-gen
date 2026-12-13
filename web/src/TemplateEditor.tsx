import { useEffect, useRef, useState } from "react";
import { stampLine, type Point } from "./constraints";
import { CLASS_COLORS, CLASS_NAMES, NUM_CLASSES } from "./terrain";

/** Template cell flags, see `core/src/classify.rs`. */
export const Excluded = { Usable: 0, Lettering: 1, NoMirror: 2 } as const;

type EditTool = { kind: "class"; cls: number } | { kind: "mark" } | { kind: "unmark" };

interface Props {
  image: ImageBitmap;
  width: number;
  height: number;
  /** Edited in place. */
  classes: Uint8Array;
  /** Edited in place. */
  excluded: Uint8Array;
  dirty: boolean;
  onEdit: () => void;
  onApply: () => void;
}

/**
 * Shows the template image with its classification on top. Classes can be
 * repainted, and lettering marked so it is never copied into a result.
 */
export default function TemplateEditor(props: Props) {
  const { image, width, height, classes, excluded } = props;
  const [tool, setTool] = useState<EditTool>({ kind: "mark" });
  const [brush, setBrush] = useState(2);
  const [opacity, setOpacity] = useState(0.45);
  const [showClasses, setShowClasses] = useState(true);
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

    const overlay = new ImageData(width, height);
    const d = overlay.data;
    for (let i = 0; i < width * height; i++) {
      if (excluded[i] === Excluded.Lettering) {
        d.set([200, 30, 30, 170], i * 4);
      } else if (showClasses) {
        const [r, gr, b] = CLASS_COLORS[classes[i]] ?? [0, 0, 0];
        d.set([r, gr, b, Math.round(opacity * 255)], i * 4);
      }
    }
    const o = new OffscreenCanvas(width, height);
    o.getContext("2d")!.putImageData(overlay, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(o, 0, 0, c.width, c.height);
  }, [image, width, height, classes, excluded, cell, opacity, showClasses, version]);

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
      if (tool.kind === "class") classes[i] = tool.cls;
      else if (tool.kind === "mark") excluded[i] = Excluded.Lettering;
      // Unmarked cells may still hold ink: keep them unmirrored to be safe.
      else excluded[i] = Excluded.NoMirror;
    }
    setVersion((v) => v + 1);
    props.onEdit();
  };

  const counts = new Array(NUM_CLASSES).fill(0);
  let marked = 0;
  for (let i = 0; i < width * height; i++) {
    counts[classes[i]]++;
    if (excluded[i] === Excluded.Lettering) marked++;
  }

  return (
    <div className="editor">
      <div className="editor-tools">
        <div className="tools wide">
          <button
            className={tool.kind === "mark" ? "active" : ""}
            title="Mark lettering, roads and symbols: these cells are never copied into a generated map"
            onClick={() => setTool({ kind: "mark" })}
          >
            Mark lettering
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
          <input type="checkbox" checked={showClasses} onChange={(e) => setShowClasses(e.target.checked)} />
          Show classes
        </label>
        <button className="primary" disabled={!props.dirty} onClick={props.onApply}>
          Apply &amp; relearn
        </button>
      </div>
      <p className="muted help">
        {width}×{height} cells · {marked} marked as lettering ·{" "}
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
