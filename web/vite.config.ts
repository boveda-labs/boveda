import { defineConfig } from "vite";

export default defineConfig({
  define: {
    // Some Stellar SDK dependencies still reference Node's `global`.
    global: "globalThis",
  },
  build: {
    target: "es2022",
  },
});
