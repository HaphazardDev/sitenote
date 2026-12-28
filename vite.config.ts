import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/widget",
    lib: {
      entry: resolve(import.meta.dirname, "src/widget/index.ts"),
      name: "SiteNote",
      fileName: (format) => (format === "es" ? "sitenote.js" : `sitenote.${format}.js`),
      formats: ["es", "iife"],
    },
    sourcemap: true,
    minify: true,
    emptyOutDir: false,
  },
});
