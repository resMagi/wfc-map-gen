import { useCallback, useEffect, useRef, useState } from "react";
import { buildConstraints, dilate, fillOutline, stampLine, type Point } from "./constraints";
import { classShares, countClasses, UNREGULATED, withShare } from "./density";
import type { FromWorker, RunState, Stats, TemplateSource, ToWorker } from "./protocol";
import { classesToImage, renderMap, type RegionPlan } from "./render";
import TemplateEditor from "./TemplateEditor";
import { useAnalysis } from "./useAnalysis";
import { CLASS_COLORS, CLASS_NAMES, Paint } from "./terrain";

type Tool = "land" | "water" | "mountain" | "forest" | "erase" | "island" | "lake" | "magic";

const TOOLS: { id: Tool; label: string; hint: string }[] = [
  { id: "island", label: "Island outline", hint: "Draw a ring – it is closed and filled with land" },
  { id: "lake", label: "Lake outline", hint: "Draw a ring – it is closed and filled with water" },
  { id: "land", label: "Land", hint: "Brush: force land" },
  { id: "water", label: "Water", hint: "Brush: force water" },
  { id: "mountain", label: "Mountains", hint: "Brush: hills or mountains" },
  { id: "forest", label: "Forest", hint: "Brush: forest" },
  { id: "erase", label: "Eraser", hint: "Brush: remove constraints" },
  { id: "magic", label: "Magic reroll", hint: "Brush over a generated map to regenerate that area" },
];

const BRUSH_PAINT: Partial<Record<Tool, number>> = {
  land: Paint.Land,
  water: Paint.Water,
  mountain: Paint.Mountain,
  forest: Paint.Forest,
  erase: Paint.None,
};

interface Settings {
  width: number;
  height: number;
  cellPx: number;
  patternSize: number;
  sampleSeed: number;
  chunkMax: number;
  chunkNoise: number;
  copyPenalty: number;
  slack: number;
  deepWater: number;
  unpaintedIsWater: boolean;
  /** Generate with the drawing's constraints (off: ignore it without clearing it). */
  useDrawing: boolean;
  /** How strongly the paper tone is evened out between rendered blocks (0..1). */
  tone: number;
  speed: number;
  seed: number;
  landRatio: number;
  /** Learn rotated/mirrored variants of the template layout. */
  mirror: boolean;
  densityStrength: number;
  /** Block size of regional budgets (0 = off). */
  regionSize: number;
  /** Template resolution for image templates. */
  cellsAcross: number;
}

const DEFAULTS: Settings = {
  width: 128,
  height: 80,
  cellPx: 7,
  patternSize: 3,
  sampleSeed: 7,
  chunkMax: 6,
  chunkNoise: 0.6,
  copyPenalty: 1,
  slack: 1,
  deepWater: 6,
  unpaintedIsWater: true,
  useDrawing: true,
  tone: 0.6,
  speed: 0,
  seed: 1,
  landRatio: 0.38,
  mirror: false,
  densityStrength: 2,
  regionSize: 8,
  cellsAcross: 250,
};

interface ImageTemplate {
  name: string;
  file: Blob;
  /** For display in the editor. */
  bitmap: ImageBitmap;
  width: number;
  height: number;
  cellPx: number;
  classes: Uint8Array;
  excluded: Uint8Array;
}

type View = "art" | "classes";

const randomSeed = () => Math.floor(Math.random() * 1_000_000);

export default function App() {
  const [settings, setSettings] = useState<Settings>({ ...DEFAULTS, seed: randomSeed() });
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setSettings((s) => ({ ...s, [key]: value }));
  const { width, height } = settings;

  const [tool, setTool] = useState<Tool>("island");
  const [brush, setBrush] = useState(3);
  const [showPaint, setShowPaint] = useState(true);
  const [showChunks, setShowChunks] = useState(false);
  const [showSymbols, setShowSymbols] = useState(true);
  const [showPlan, setShowPlan] = useState(false);
  const [plan, setPlan] = useState<RegionPlan | null>(null);

  const [workerReady, setWorkerReady] = useState(false);
  const [modelInfo, setModelInfo] = useState<{ patterns: number; ms: number } | null>(null);
  const [sample, setSample] = useState<{ data: Uint8Array; width: number; height: number } | null>(null);
  const [targets, setTargets] = useState<number[] | null>(null);
  /** The user's own area shares, replacing the template's. */
  const [customTargets, setCustomTargets] = useState<number[] | null>(null);
  const [counts, setCounts] = useState<Uint32Array | null>(null);
  const [tpl, setTpl] = useState<ImageTemplate | null>(null);
  const [useImage, setUseImage] = useState(false);
  const [tplVersion, setTplVersion] = useState(0);
  const [tplDirty, setTplDirty] = useState(false);
  const [tplLoading, setTplLoading] = useState(false);
  const [tab, setTab] = useState<"map" | "template">("map");
  const [view, setView] = useState<View>("art");
  const [art, setArt] = useState<{ id: number; bitmap: ImageBitmap; ms: number } | null>(null);
  const [rendering, setRendering] = useState(false);
  const [classes, setClasses] = useState<Uint8Array | null>(null);
  const [chunks, setChunks] = useState<Uint32Array | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [runState, setRunState] = useState<RunState | "idle">("idle");
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const paint = useRef(new Uint8Array(width * height));
  const magic = useRef<Uint8Array | null>(null);
  const [paintVersion, setPaintVersion] = useState(0);
  const lasso = useRef<Point[] | null>(null);
  const lastPoint = useRef<Point | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sampleRef = useRef<HTMLCanvasElement>(null);
  const worker = useRef<Worker | null>(null);
  const tplRef = useRef(tpl);
  tplRef.current = tpl;
  const ai = useAnalysis(({ classes, excluded }, commit) => {
    setTpl((t) => t && { ...t, classes, excluded });
    if (commit) {
      // A fresh analysis is what the user wants to generate from.
      setTplDirty(false);
      setTplVersion((v) => v + 1);
    } else setTplDirty(true);
  });
  const resetAi = ai.reset;
  const fileRef = useRef<HTMLInputElement>(null);
  const runId = useRef(0);
  const pendingRandom = useRef(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const effectiveTargets = targets && (customTargets ?? targets);
  const targetsRef = useRef(effectiveTargets);
  targetsRef.current = effectiveTargets;
  const tplDirtyRef = useRef(tplDirty);
  tplDirtyRef.current = tplDirty;
  /** Generate as soon as the model rebuilt from pending template edits is ready. */
  const pendingGenerate = useRef(false);
  const imageModeRef = useRef(false);
  imageModeRef.current = useImage && tpl !== null;

  const send = (msg: ToWorker, transfer: Transferable[] = []) => worker.current?.postMessage(msg, transfer);

  const generate = useCallback(() => {
    if (tplDirtyRef.current) {
      // Template edits not used yet: rebuild the model first, then come back.
      tplDirtyRef.current = false;
      pendingGenerate.current = true;
      setTplDirty(false);
      setTplVersion((v) => v + 1);
      return;
    }
    const s = settingsRef.current;
    const allowed = s.useDrawing
      ? buildConstraints(paint.current, s, s.slack, s.unpaintedIsWater, s.deepWater)
      : new Uint32Array(s.width * s.height);
    runId.current += 1;
    setError(null);
    setRunState("running");
    setArt(null);
    send(
      {
        type: "generate",
        id: runId.current,
        allowed,
        config: {
          width: s.width,
          height: s.height,
          seed: s.seed,
          chunkMax: s.chunkMax,
          chunkNoise: s.chunkNoise,
          copyPenalty: s.copyPenalty,
          targets: targetsRef.current ?? [],
          densityStrength: targetsRef.current ? s.densityStrength : 0,
          regionSize: s.regionSize,
          stepsPerFrame: s.speed,
        },
      },
      [allowed.buffer],
    );
  }, []);

  // Worker lifecycle
  useEffect(() => {
    const w = new Worker(new URL("./wfc.worker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const msg = e.data;
      switch (msg.type) {
        case "ready":
          setWorkerReady(true);
          break;
        case "template":
          setTplLoading(false);
          setTpl((t) =>
            t && {
              ...t,
              width: msg.width,
              height: msg.height,
              cellPx: msg.cellPx,
              classes: msg.classes,
              excluded: msg.excluded,
            },
          );
          resetAi(msg);
          setTplDirty(false);
          setTplVersion((v) => v + 1);
          break;
        case "model":
          setModelInfo({ patterns: msg.patternCount, ms: msg.ms });
          setSample({ data: msg.sample, width: msg.sampleWidth, height: msg.sampleHeight });
          setTargets(classShares(countClasses(msg.sample)));
          if (pendingGenerate.current) {
            pendingGenerate.current = false;
            generate();
          }
          break;
        case "progress":
          if (msg.id !== runId.current) break;
          setClasses(msg.classes);
          setChunks(msg.chunks);
          setCounts(msg.counts);
          setStats(msg.stats);
          setRunState(msg.state);
          setElapsed(msg.ms);
          if (msg.state === "done" && imageModeRef.current) {
            setRendering(true);
            send({ type: "render", id: msg.id, seed: settingsRef.current.seed, tone: settingsRef.current.tone });
          }
          break;
        case "plan":
          if (msg.id === runId.current) setPlan(msg.width > 0 ? msg : null);
          break;
        case "art":
          if (msg.id !== runId.current) {
            msg.bitmap.close();
            break;
          }
          setRendering(false);
          setArt({ id: msg.id, bitmap: msg.bitmap, ms: msg.ms });
          break;
        case "landMask": {
          const p = new Uint8Array(msg.mask.length);
          msg.mask.forEach((v, i) => (p[i] = v ? Paint.Land : Paint.Water));
          paint.current = p;
          setPaintVersion((v) => v + 1);
          if (pendingRandom.current) {
            pendingRandom.current = false;
            generate();
          }
          break;
        }
        case "error":
          setError(msg.message);
          setRunState("failed");
          setRendering(false);
          setTplLoading(false);
          pendingGenerate.current = false;
          break;
      }
    };
    return () => w.terminate();
  }, [generate]);

  // (Re)build the model when its inputs change
  const imageMode = useImage && tpl !== null;
  useEffect(() => {
    if (!workerReady) return;
    if (useImage && !tpl) return;
    const t = tplRef.current;
    if (imageMode && t && t.classes.length === 0) {
      setModelInfo(null); // still being classified
      return;
    }
    const source: TemplateSource =
      imageMode && t
        ? { kind: "image", classes: t.classes.slice(), excluded: t.excluded.slice() }
        : { kind: "noise", seed: settings.sampleSeed, size: 96 };
    setModelInfo(null);
    setTargets(null);
    send({
      type: "model",
      config: { source, patternSize: settings.patternSize, symmetry: settings.mirror ? 8 : 1 },
    });
    // tplVersion: a new template was loaded or edits were applied
  }, [workerReady, imageMode, tplVersion, settings.patternSize, settings.sampleSeed, settings.mirror]);

  // Resize the paint layer with the map
  useEffect(() => {
    if (paint.current.length !== width * height) {
      paint.current = new Uint8Array(width * height);
      setClasses(null);
      setChunks(null);
      setStats(null);
      setRunState("idle");
      setPaintVersion((v) => v + 1);
    }
  }, [width, height]);

  const showArt = view === "art" && art !== null && runState === "done";

  const draw = useCallback(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const sized = classes && classes.length === width * height;
    renderMap(
      ctx,
      {
        width,
        height,
        classes: sized ? classes : null,
        chunks: sized ? chunks : null,
        paint: paint.current,
        magic: magic.current,
        art: showArt ? art.bitmap : null,
        plan: showPlan ? plan : null,
      },
      { cellPx: settings.cellPx, showPaint: showPaint && settings.useDrawing, showChunks, showSymbols: showSymbols && runState === "done" },
    );
    const pts = lasso.current;
    if (pts && pts.length > 1) {
      const px = settings.cellPx;
      ctx.strokeStyle = tool === "lake" ? "#1d4f91" : "#7a4b12";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(pts[0].x * px, pts[0].y * px);
      for (const p of pts) ctx.lineTo(p.x * px, p.y * px);
      ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }, [classes, chunks, width, height, settings.cellPx, showPaint, settings.useDrawing, showChunks, showSymbols, runState, tool, showArt, art, showPlan, plan]);

  useEffect(draw, [draw, paintVersion, tab]);

  // Render the finished map again when the tone setting changes.
  const artRef = useRef(art);
  artRef.current = art;
  useEffect(() => {
    if (!artRef.current || runState !== "done" || !imageModeRef.current) return;
    setRendering(true);
    send({ type: "render", id: runId.current, seed: settingsRef.current.seed, tone: settings.tone });
    // only on tone changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.tone]);

  // Template preview
  useEffect(() => {
    const c = sampleRef.current;
    if (!c || !sample) return;
    c.width = sample.width;
    c.height = sample.height;
    c.getContext("2d")!.putImageData(classesToImage(sample.data, sample.width, sample.height), 0, 0);
  }, [sample, tab]);

  // ---------------------------------------------------------------- input

  const toCell = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * width,
      y: ((e.clientY - rect.top) / rect.height) * height,
    };
  };

  const brushAt = (p: Point) => {
    const prev = lastPoint.current ?? p;
    if (tool === "magic") {
      magic.current ??= new Uint8Array(width * height);
      stampLine(magic.current, settings, prev, p, brush, 1);
    } else {
      stampLine(paint.current, settings, prev, p, brush, BRUSH_PAINT[tool] ?? 0);
    }
    lastPoint.current = p;
    setPaintVersion((v) => v + 1);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === "magic" && runState !== "done" && runState !== "stopped") return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool !== "magic" && !settings.useDrawing) set("useDrawing", true);
    const p = toCell(e);
    if (tool === "island" || tool === "lake") {
      lasso.current = [p];
      draw();
    } else {
      lastPoint.current = null;
      brushAt(p);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const p = toCell(e);
    if (lasso.current) {
      lasso.current.push(p);
      draw();
    } else if (lastPoint.current) {
      brushAt(p);
    }
  };

  const onPointerUp = () => {
    if (lasso.current) {
      fillOutline(paint.current, settings, lasso.current, tool === "lake" ? Paint.Water : Paint.Land);
      lasso.current = null;
      setPaintVersion((v) => v + 1);
    }
    if (tool === "magic" && magic.current) {
      const mask = dilate(magic.current, settings, 0);
      magic.current = null;
      runId.current += 1;
      setRunState("running");
      setArt(null);
      send({ type: "regenerate", id: runId.current, mask, stepsPerFrame: settings.speed }, [mask.buffer]);
    }
    lastPoint.current = null;
  };

  // -------------------------------------------------------------- actions

  const randomMap = () => {
    const seed = randomSeed();
    set("seed", seed);
    setSettings((s) => ({ ...s, seed, useDrawing: true }));
    settingsRef.current = { ...settingsRef.current, seed, useDrawing: true };
    pendingRandom.current = true;
    send({ type: "landMask", width, height, seed, landRatio: settings.landRatio });
  };

  const clearPaint = () => {
    paint.current = new Uint8Array(width * height);
    setPaintVersion((v) => v + 1);
  };

  const exportPng = () => {
    let c = canvasRef.current;
    if (!c) return;
    if (showArt) {
      // full template resolution instead of the on-screen size
      c = document.createElement("canvas");
      c.width = art.bitmap.width;
      c.height = art.bitmap.height;
      c.getContext("2d")!.drawImage(art.bitmap, 0, 0);
    }
    const a = document.createElement("a");
    a.download = `wfc-map-${settings.seed}.png`;
    a.href = c.toDataURL("image/png");
    a.click();
  };

  const loadTemplate = async (file: Blob, name: string, cellsAcross: number) => {
    try {
      setTplLoading(true);
      setError(null);
      const [display, forWorker] = await Promise.all([createImageBitmap(file), createImageBitmap(file)]);
      tpl?.bitmap.close();
      const empty = new Uint8Array(0);
      setTpl({ name, file, bitmap: display, width: 0, height: 0, cellPx: 0, classes: empty, excluded: empty });
      setUseImage(true);
      // 3x3 patterns remember how the template's edges bend (2x2 ones only
      // know straight edges, so forests and ranges come out as boxes); the
      // areas found in the template keep them solvable without mirrored
      // variants. Smaller chunks leave more of the shape to the patterns.
      setSettings((s) => ({ ...s, patternSize: 3, mirror: false, chunkMax: 4, cellPx: Math.max(s.cellPx, 8) }));
      send({ type: "loadTemplate", bitmap: forWorker, cellsAcross }, [forWorker]);
    } catch (err) {
      setTplLoading(false);
      setError(`Could not load image: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) void loadTemplate(file, file.name, settings.cellsAcross);
  };

  const useNoiseTemplate = () => {
    setUseImage(false);
    setSettings((s) => ({ ...s, patternSize: 3, mirror: false, chunkMax: 6 }));
    if (tab === "template") setTab("map");
  };

  const applyTemplateEdits = () => {
    setTplDirty(false);
    setTplVersion((v) => v + 1);
  };

  const busy = runState === "running";
  const progress = stats ? 1 - stats.undecided / (width * height) : 0;

  return (
    <div className="app">
      <header>
        <h1>WFC Fantasy Map Generator</h1>
        <span className="sub">Wave Function Collapse · Rust/WASM core · variable-size chunk collapse</span>
      </header>

      <main>
        <aside className="panel">
          <section>
            <h2>Draw</h2>
            <div className="tools">
              {TOOLS.map((t) => (
                <button
                  key={t.id}
                  className={tool === t.id ? "active" : ""}
                  title={t.hint}
                  onClick={() => setTool(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <Slider label="Brush size" value={brush} min={1} max={12} step={1} onChange={setBrush} />
            <label className="check">
              <input
                type="checkbox"
                checked={settings.unpaintedIsWater}
                onChange={(e) => set("unpaintedIsWater", e.target.checked)}
              />
              Unpainted area is water
            </label>
            <Slider
              label="Coast freedom"
              hint="Cells around a painted edge that the algorithm may shape freely"
              value={settings.slack}
              min={0}
              max={4}
              step={1}
              onChange={(v) => set("slack", v)}
            />
            <Slider
              label="Deep sea distance"
              hint="Water at least this far from land is always deep (0 = off)"
              value={settings.deepWater}
              min={0}
              max={16}
              step={1}
              onChange={(v) => set("deepWater", v)}
            />
            <div className="row">
              <label
                className="check"
                title="Off: generate freely, ignoring the drawing without clearing it. Drawing again turns it back on"
              >
                <input type="checkbox" checked={settings.useDrawing} onChange={(e) => set("useDrawing", e.target.checked)} />
                Use drawing
              </label>
              <button onClick={clearPaint}>Clear drawing</button>
            </div>
          </section>

          <section>
            <h2>Generate</h2>
            <div className="row">
              <button className="primary" disabled={!modelInfo || busy} onClick={generate}>
                Generate
              </button>
              <button className="primary" disabled={!modelInfo || busy} onClick={randomMap}>
                Random map
              </button>
              {busy && <button onClick={() => send({ type: "stop" })}>Stop</button>}
            </div>
            <div className="row seed">
              <label>
                Seed
                <input type="number" value={settings.seed} onChange={(e) => set("seed", Number(e.target.value) || 0)} />
              </label>
              <button onClick={() => set("seed", randomSeed())} title="New seed">
                ⟳
              </button>
            </div>
            <Slider
              label="Land share (random map)"
              value={settings.landRatio}
              min={0.1}
              max={0.7}
              step={0.01}
              onChange={(v) => set("landRatio", v)}
            />
            <Slider
              label="Animation"
              hint="Steps per frame, 0 = as fast as possible"
              value={settings.speed}
              min={0}
              max={20}
              step={1}
              onChange={(v) => set("speed", v)}
            />
          </section>

          <section>
            <h2>Chunks</h2>
            <Slider
              label="Max chunk size"
              hint="Largest piece copied from the template in one go (cells per side). 1 = classic cell-by-cell WFC"
              value={settings.chunkMax}
              min={1}
              max={16}
              step={1}
              onChange={(v) => set("chunkMax", v)}
            />
            <Slider
              label="Size noise"
              hint="0 = always the max size, 1 = sizes vary freely"
              value={settings.chunkNoise}
              min={0}
              max={1}
              step={0.05}
              onChange={(v) => set("chunkNoise", v)}
            />
            <Slider
              label="Copy penalty"
              hint="How strongly to avoid reusing the same part of the template"
              value={settings.copyPenalty}
              min={0}
              max={5}
              step={0.1}
              onChange={(v) => set("copyPenalty", v)}
            />
          </section>

          <section>
            <h2>Template</h2>
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={onFile} />
            <div className="row">
              <button onClick={() => fileRef.current?.click()} disabled={tplLoading}>
                {tplLoading ? "Analysing…" : "Load map image…"}
              </button>
              {tpl && !useImage && <button onClick={() => setUseImage(true)}>Use {tpl.name}</button>}
              {imageMode && <button onClick={useNoiseTemplate}>Use built-in</button>}
            </div>
            <div className="template">
              <canvas ref={sampleRef} className="sample" />
              <div>
                <div className="muted">
                  {imageMode && tpl ? `${tpl.name} · ${tpl.width}×${tpl.height} cells à ${tpl.cellPx}px` : "Built-in template (noise terrain)"}
                </div>
                {imageMode ? (
                  <NumberField
                    label="Cells across"
                    value={settings.cellsAcross}
                    min={60}
                    max={400}
                    onChange={(v) => {
                      set("cellsAcross", v);
                      if (tpl) void loadTemplate(tpl.file, tpl.name, v);
                    }}
                  />
                ) : (
                  <NumberField
                    label="Template seed"
                    value={settings.sampleSeed}
                    min={0}
                    max={99999}
                    onChange={(v) => set("sampleSeed", v)}
                  />
                )}
                <div className="muted">
                  {modelInfo ? `${modelInfo.patterns} patterns · ${modelInfo.ms.toFixed(0)} ms` : "learning patterns…"}
                </div>
              </div>
            </div>
            {imageMode && (
              <div className="row">
                <button onClick={() => setTab("template")}>Edit classes &amp; lettering…</button>
              </div>
            )}
            <Slider
              label="Pattern size N"
              hint="Size of the overlapping patterns learned from the template. 3 keeps the curves of coasts, forests and ranges; 2 is much faster but gives boxy shapes; use 2 if a template cannot be solved"
              value={settings.patternSize}
              min={2}
              max={4}
              step={1}
              onChange={(v) => set("patternSize", v)}
            />
            <label className="check" title="Also learn rotated and mirrored variants of the template's layout: more variety and coasts facing every direction. Drawings and lettering in the rendered map are never mirrored.">
              <input type="checkbox" checked={settings.mirror} onChange={(e) => set("mirror", e.target.checked)} />
              Rotate &amp; mirror layout
            </label>
          </section>

          <section>
            <h2>Density</h2>
            <Slider
              label="Match template shares"
              hint="How strongly the area share of each terrain is pulled towards the template's (0 = off)"
              value={settings.densityStrength}
              min={0}
              max={4}
              step={0.25}
              onChange={(v) => set("densityStrength", v)}
            />
            <Slider
              label="Regional budgets"
              hint="Block size (cells) with their own targets: terrain is concentrated like in the template, mountains along ranges, forests in patches. 0 = one global target (terrain spreads evenly)"
              value={settings.regionSize}
              min={0}
              max={24}
              step={4}
              onChange={(v) => set("regionSize", v)}
            />
            <ShareTable
              template={targets}
              targets={effectiveTargets}
              custom={customTargets !== null}
              counts={counts}
              onChange={(c, v) => {
                if (!targets) return;
                setCustomTargets(withShare(customTargets ?? targets, c, v));
                if (settings.densityStrength === 0) set("densityStrength", 2);
              }}
              onReset={() => setCustomTargets(null)}
            />
          </section>

          <section>
            <h2>Map</h2>
            <div className="row two">
              <NumberField label="Width" value={settings.width} min={16} max={320} onChange={(v) => set("width", v)} />
              <NumberField label="Height" value={settings.height} min={16} max={240} onChange={(v) => set("height", v)} />
            </div>
            <Slider label="Cell size (px)" value={settings.cellPx} min={2} max={24} step={1} onChange={(v) => set("cellPx", v)} />
          </section>

          <section>
            <h2>View</h2>
            {imageMode && (
              <div className="tools">
                <button className={view === "art" ? "active" : ""} onClick={() => setView("art")}>
                  Art
                </button>
                <button className={view === "classes" ? "active" : ""} onClick={() => setView("classes")}>
                  Classes
                </button>
              </div>
            )}
            {imageMode && (
              <Slider
                label="Even out tones"
                hint="Pulls the paper tone of every rendered block towards its surroundings, so the quilt of template pieces does not show as light and dark tiles. Texture and drawings stay; 0 = off"
                value={settings.tone}
                min={0}
                max={1}
                step={0.1}
                onChange={(v) => set("tone", v)}
              />
            )}
            <label className="check">
              <input type="checkbox" checked={showPaint} onChange={(e) => setShowPaint(e.target.checked)} />
              Show drawing
            </label>
            <label className="check">
              <input type="checkbox" checked={showChunks} onChange={(e) => setShowChunks(e.target.checked)} />
              Show chunk borders
            </label>
            <label className="check" title="Overlay the regional budgets: where mountains/hills (brown) and forest (green) are planned">
              <input type="checkbox" checked={showPlan} disabled={!plan} onChange={(e) => setShowPlan(e.target.checked)} />
              Show region plan
            </label>
            <label className="check">
              <input type="checkbox" checked={showSymbols} onChange={(e) => setShowSymbols(e.target.checked)} />
              Map symbols
            </label>
            <div className="row">
              <button disabled={!classes} onClick={exportPng}>
                Export PNG
              </button>
            </div>
          </section>
        </aside>

        <div className="stage">
          <div className="status">
            <span className={`badge ${runState}`}>{runState}</span>
            {stats && (
              <>
                <span>{(progress * 100).toFixed(0)}%</span>
                <span>{elapsed.toFixed(0)} ms</span>
                <span>{stats.steps} steps</span>
                <span>
                  {stats.chunks} chunks ({stats.chunkCells} cells)
                </span>
                <span>{stats.singleCells} single</span>
                <span>{stats.backtracks} backtracks</span>
                <span>{stats.resets} resets</span>
                {stats.relaxed > 0 && <span className="warn">{stats.relaxed} constraints relaxed</span>}
              </>
            )}
            {rendering && <span>rendering art…</span>}
            {art && !rendering && <span>art {art.ms.toFixed(0)} ms</span>}
            {error && <span className="warn">{error}</span>}
          </div>
          {imageMode && (
            <div className="tabs">
              <button
                className={tab === "map" ? "active" : ""}
                onClick={() => {
                  if (tplDirty) applyTemplateEdits();
                  setTab("map");
                }}
              >
                Map
              </button>
              <button className={tab === "template" ? "active" : ""} onClick={() => setTab("template")}>
                Template{tplDirty ? " *" : ""}
              </button>
            </div>
          )}
          {tab === "template" && imageMode && tpl && tpl.width > 0 ? (
            <TemplateEditor
              image={tpl.bitmap}
              width={tpl.width}
              height={tpl.height}
              classes={tpl.classes}
              excluded={tpl.excluded}
              strokes={ai.strokes.current}
              dirty={tplDirty}
              ai={ai.ai}
              onEdit={() => setTplDirty(true)}
              onApply={applyTemplateEdits}
              onAnalyse={() => void ai.analyse(tpl.file)}
              onMapping={ai.setMapping}
              onLearn={ai.learn}
              onForget={ai.forget}
              onSkipUnusual={ai.setSkipUnusual}
              onSmoothAreas={ai.setSmoothAreas}
            />
          ) : (
          <>
          <div className="canvas-wrap">
            <canvas
              ref={canvasRef}
              className={`map tool-${tool}${showArt ? " art" : ""}`}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            />
          </div>
          <p className="muted help">
            {TOOLS.find((t) => t.id === tool)?.hint}. Draw an island outline (or press <b>Random map</b>), then{" "}
            <b>Generate</b>.
          </p>
          </>
          )}
        </div>
      </main>
    </div>
  );
}

function Slider(props: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="slider" title={props.hint}>
      <span>
        {props.label}
        <b>{props.value}</b>
      </span>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
    </label>
  );
}

function NumberField(props: { label: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(props.value));
  useEffect(() => setText(String(props.value)), [props.value]);
  const commit = () => {
    const v = Math.round(Number(text));
    if (Number.isFinite(v)) props.onChange(Math.min(props.max, Math.max(props.min, v)));
    else setText(String(props.value));
  };
  return (
    <label className="number">
      {props.label}
      <input
        type="number"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </label>
  );
}

function ShareTable({
  template,
  targets,
  custom,
  counts,
  onChange,
  onReset,
}: {
  template: number[] | null;
  targets: number[] | null;
  custom: boolean;
  counts: Uint32Array | null;
  onChange: (cls: number, share: number) => void;
  onReset: () => void;
}) {
  const actual = counts ? classShares(counts) : null;
  return (
    <>
      <table className="shares">
        <thead>
          <tr>
            <th />
            <th>Template</th>
            <th title="Area share the generator aims for. Type a value to override the template; the other terrains make room">
              Target
            </th>
            <th>Map</th>
          </tr>
        </thead>
        <tbody>
          {CLASS_NAMES.map((name, c) =>
            UNREGULATED.includes(c) ? null : (
              <tr key={name}>
                <td>
                  <i style={{ background: `rgb(${CLASS_COLORS[c].join(",")})` }} />
                  {name}
                </td>
                <td>{template ? pct(template[c]) : "–"}</td>
                <td>
                  {targets ? (
                    <input
                      className={custom && template && Math.abs(targets[c] - template[c]) > 0.0005 ? "share custom" : "share"}
                      type="number"
                      min={0}
                      max={100}
                      step={0.5}
                      value={Math.round(targets[c] * 1000) / 10}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) onChange(c, Math.min(100, Math.max(0, v)) / 100);
                      }}
                    />
                  ) : (
                    "–"
                  )}
                </td>
                <td className={actual && targets ? deviation(actual[c], targets[c]) : ""}>
                  {actual ? pct(actual[c]) : "–"}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
      {custom && (
        <div className="row">
          <button onClick={onReset}>Reset to template</button>
        </div>
      )}
    </>
  );
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

function deviation(actual: number, target: number): string {
  const d = Math.abs(actual - target);
  return d > Math.max(0.02, target * 0.5) ? "off" : "";
}
