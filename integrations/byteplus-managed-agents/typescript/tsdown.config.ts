import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs", "esm"],
  dts: true,
  fixedExtension: false,
  clean: true,
  sourcemap: true,
  external: ["rxjs", "@ag-ui/core", "@ag-ui/client"],
});
