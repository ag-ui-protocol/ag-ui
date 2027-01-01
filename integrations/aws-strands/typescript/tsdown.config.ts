import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      server: "src/server.ts",
    },
    format: ["cjs", "esm"],
    dts: true,
    exports: true,
    fixedExtension: false,
    sourcemap: true,
    clean: true,
    minify: true,
  },
  // Built in its own module graph so CJS code-splitting cannot create a shared
  // chunk that pulls `./index.js` (and its Node built-in / `@strands-agents/sdk`
  // runtime imports) into `@ag-ui/aws-strands/mapping`.
  {
    entry: {
      mapping: "src/mapping.ts",
    },
    format: ["cjs", "esm"],
    dts: true,
    exports: true,
    fixedExtension: false,
    sourcemap: true,
    clean: false,
    minify: true,
  },
]);
