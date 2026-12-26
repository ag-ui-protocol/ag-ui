import path from "path";
import { defineConfig } from "vitest/config";

// Tests run against the sibling packages' source, not their built dist, so a
// change to @ag-ui/client is tested here without a rebuild (as in the client's
// own vitest config). "@/" is the client source's own import alias; this
// package's source does not use it.
const packages = path.resolve(
  __dirname,
  "../../../../sdks/typescript/packages",
);

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["**/*.test.ts"],
    passWithNoTests: true,
    coverage: {
      provider: "istanbul",
      reporter: ["text", "json", "html"],
      reportsDirectory: "./coverage",
    },
  },
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${packages}/client/src/` },
      {
        find: /^@ag-ui\/client$/,
        replacement: `${packages}/client/src/index.ts`,
      },
      {
        find: /^@ag-ui\/core\/schemas$/,
        replacement: `${packages}/core/src/schemas.ts`,
      },
      { find: /^@ag-ui\/core$/, replacement: `${packages}/core/src/index.ts` },
      {
        find: /^@ag-ui\/proto$/,
        replacement: `${packages}/proto/src/index.ts`,
      },
      {
        find: /^@ag-ui\/encoder$/,
        replacement: `${packages}/encoder/src/index.ts`,
      },
    ],
  },
});
