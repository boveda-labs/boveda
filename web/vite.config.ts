import { defineConfig } from "vite";

export default defineConfig({
  // Relative asset paths, so the same build works at the domain root and
  // under GitHub Pages (boveda-labs.github.io/boveda/). Routing uses #hash.
  base: "./",
  define: {
    // Some Stellar SDK dependencies still reference Node's `global`.
    global: "globalThis",
  },
  build: {
    target: "es2022",
  },
});
