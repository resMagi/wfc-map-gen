import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  worker: { format: "es" },
  // onnxruntime-web loads its own wasm; pre-bundling breaks that.
  optimizeDeps: { exclude: ["onnxruntime-web"] },
});
