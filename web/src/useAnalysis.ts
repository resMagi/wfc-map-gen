import { useCallback, useEffect, useRef, useState } from "react";
import {
  cellLabels,
  compose,
  NO_STROKE,
  NUM_LABELS,
  patchesToCells,
  suggestMapping,
  trainingSet,
  type Analysis,
} from "./analysis";
import type { AnalyseFromWorker, AnalyseToWorker } from "./protocol";
import type { AiState } from "./TemplateEditor";

interface Grids {
  width: number;
  height: number;
  classes: Uint8Array;
  excluded: Uint8Array;
}

/** Share of the most unusual cells per class that is not copied. */
const DEFAULT_SKIP = 0.1;

const IDLE: AiState = { analysis: null, mapping: [], reasons: [], skipUnusual: DEFAULT_SKIP, learned: false, progress: null, error: null };

/**
 * AI classification of an image template: runs the analysis worker, keeps
 * the cluster mapping and the user's strokes, and writes the resulting class
 * grid and exclusion flags through `apply`.
 */
export function useAnalysis(apply: (grids: { classes: Uint8Array; excluded: Uint8Array }) => void) {
  const [ai, setAi] = useState<AiState>(IDLE);
  const aiRef = useRef(ai);
  aiRef.current = ai;
  const worker = useRef<Worker | null>(null);
  /** The colour heuristic's result for the loaded template, used to suggest a label per cluster. */
  const heuristic = useRef<Grids | null>(null);
  const strokes = useRef(new Uint8Array(0));
  const applyRef = useRef(apply);
  applyRef.current = apply;

  const skipRef = useRef(DEFAULT_SKIP);
  const recompose = (a: Analysis, labels: Uint8Array) =>
    applyRef.current(
      compose(a.width, a.height, labels, a.text, strokes.current, { unusual: a.unusual, skipUnusual: skipRef.current }),
    );

  useEffect(() => () => worker.current?.terminate(), []);

  const getWorker = () => {
    if (worker.current) return worker.current;
    const w = new Worker(new URL("./analyse.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<AnalyseFromWorker>) => {
      const msg = e.data;
      const h = heuristic.current;
      switch (msg.type) {
        case "progress":
          setAi((s) => ({ ...s, progress: { stage: msg.stage, done: msg.done, total: msg.total } }));
          break;
        case "result": {
          if (!h || h.width !== msg.width || h.height !== msg.height) break; // template changed meanwhile
          const { mapping, reasons, clusters, clusterCount } = suggestMapping(msg, h.classes, h.excluded);
          const analysis: Analysis = { ...msg, clusters, clusterCount, learned: null };
          setAi((s) => ({ ...s, analysis, mapping, reasons, learned: false, progress: null, error: null }));
          recompose(analysis, cellLabels(analysis, mapping));
          break;
        }
        case "learned": {
          const a = aiRef.current.analysis;
          if (!a) break;
          const analysis = { ...a, learned: patchesToCells(msg.pred, a) };
          setAi((s) => ({ ...s, analysis, learned: true, progress: null }));
          recompose(analysis, analysis.learned);
          break;
        }
        case "error":
          setAi((s) => ({ ...s, progress: null, error: msg.message }));
          break;
      }
    };
    w.onerror = (e) => setAi((s) => ({ ...s, progress: null, error: e.message || "analysis failed" }));
    worker.current = w;
    return w;
  };

  const post = (msg: AnalyseToWorker, transfer: Transferable[] = []) => getWorker().postMessage(msg, transfer);

  /** A new template was classified by the heuristic: forget the previous analysis. */
  const reset = useCallback((grids: Grids) => {
    heuristic.current = { ...grids, classes: grids.classes.slice(), excluded: grids.excluded.slice() };
    strokes.current = new Uint8Array(grids.width * grids.height).fill(NO_STROKE);
    setAi({ ...IDLE, skipUnusual: skipRef.current });
  }, []);

  const analyse = async (file: Blob) => {
    const h = heuristic.current;
    if (!h) return;
    setAi((s) => ({ ...s, progress: { stage: "Starting", done: 0, total: 0 }, error: null }));
    try {
      const bitmap = await createImageBitmap(file);
      post({ type: "analyse", bitmap, width: h.width, height: h.height }, [bitmap]);
    } catch (err) {
      setAi((s) => ({ ...s, progress: null, error: err instanceof Error ? err.message : String(err) }));
    }
  };

  const setMapping = (cluster: number, label: number) => {
    const a = aiRef.current.analysis;
    if (!a) return;
    const mapping = aiRef.current.mapping.slice();
    mapping[cluster] = label;
    setAi((s) => ({ ...s, mapping }));
    recompose(a, cellLabels(a, mapping));
  };

  const learn = () => {
    const { analysis: a, mapping } = aiRef.current;
    if (!a) return;
    const set = trainingSet(a, mapping, strokes.current);
    if (!set) return;
    setAi((s) => ({ ...s, progress: { stage: "Learning", done: 0, total: 0 }, error: null }));
    post({ type: "learn", ...set, classes: NUM_LABELS, seed: 1 }, [set.labels.buffer, set.weights.buffer]);
  };

  const forget = () => {
    const { analysis: a, mapping } = aiRef.current;
    if (!a) return;
    const analysis = { ...a, learned: null };
    setAi((s) => ({ ...s, analysis, learned: false }));
    recompose(analysis, cellLabels(analysis, mapping));
  };

  const setSkipUnusual = (skip: number) => {
    skipRef.current = skip;
    setAi((s) => ({ ...s, skipUnusual: skip }));
    const { analysis: a, mapping } = aiRef.current;
    if (a) recompose(a, cellLabels(a, mapping));
  };

  return { ai, strokes, reset, analyse, setMapping, learn, forget, setSkipUnusual };
}
