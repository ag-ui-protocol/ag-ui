import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json";

/**
 * Regression guard for #2418.
 *
 * In the workspace, `@ag-ui/core` and `@ag-ui/client` resolve through
 * `workspace:*` devDependencies, so CI never exercises the floor declared in
 * `peerDependencies`. A consumer installing `@ag-ui/mastra` from npm resolves
 * that floor instead — if it is lower than the version that actually exports
 * the symbols `src/` imports, the package fails to load at require time.
 *
 * The adapter speaks AG-UI 1.0: `PROTOCOL_VERSION` and `contentToText` first
 * ship in `@ag-ui/core@1.0.0`, and it relies on the 1.0 client's compatibility
 * boundary to upgrade retired input shapes (the `binary` part) before `run()`,
 * so the declared floors must not admit anything older.
 */
const MIN_CORE = "1.0.0";
const MIN_CLIENT = "1.0.0";

/** Minimum version admitted by a `>=x.y.z` range. */
function floorOf(range: string): string {
  const match = /^>=\s*(\d+\.\d+\.\d+)$/.exec(range.trim());
  if (!match) {
    throw new Error(
      `Expected a ">=x.y.z" peer range so the floor can be checked, got "${range}"`,
    );
  }
  return match[1];
}

function compare(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

describe("peer dependency floors (#2418)", () => {
  it("declares an @ag-ui/core floor that exports every symbol src/ imports", () => {
    const range = pkg.peerDependencies["@ag-ui/core"];
    expect(compare(floorOf(range), MIN_CORE)).toBeGreaterThanOrEqual(0);
  });

  it("declares an @ag-ui/client floor that exports every symbol src/ imports", () => {
    const range = pkg.peerDependencies["@ag-ui/client"];
    expect(compare(floorOf(range), MIN_CLIENT)).toBeGreaterThanOrEqual(0);
  });

  it("does not declare a floor above the workspace version under test", () => {
    // The floors must stay reachable: a floor newer than what the workspace
    // builds and tests against would be untested by CI.
    const coreVersion = require("@ag-ui/core/package.json").version;
    const clientVersion = require("@ag-ui/client/package.json").version;
    expect(
      compare(floorOf(pkg.peerDependencies["@ag-ui/core"]), coreVersion),
    ).toBeLessThanOrEqual(0);
    expect(
      compare(floorOf(pkg.peerDependencies["@ag-ui/client"]), clientVersion),
    ).toBeLessThanOrEqual(0);
  });

  it("uses the AG-UI 1.0 CopilotKit baseline for the integration and its tests", () => {
    // `@ag-ui/mastra/copilotkit` is for CopilotKit 1.x and
    // `@ag-ui/mastra/copilotkit-2` for CopilotKit 2.x, so the peer takes both.
    expect(pkg.peerDependencies["@copilotkit/runtime"]).toBe(
      "^1.76.0 || >=2.0.0-rc.0 <3.0.0-0",
    );
    expect(pkg.devDependencies["@copilotkit/runtime"]).toBe("1.76.0");
    expect(pkg.devDependencies["@copilotkit/runtime-2"]).toBe(
      "npm:@copilotkit/runtime@2.0.0-rc.46",
    );
    expect(pkg.devDependencies["@copilotkit/shared"]).toBe("1.76.0");
  });

  it("declares CopilotKit as an optional peer for the dedicated integration", () => {
    expect(pkg.peerDependenciesMeta["@copilotkit/runtime"]).toEqual({
      optional: true,
    });
  });

  it("declares @mastra/client-js as an optional peer for remote agents", () => {
    expect(pkg.peerDependenciesMeta["@mastra/client-js"]).toEqual({
      optional: true,
    });
  });

  it("imports @mastra/client-js for types only, except on demand in mastra.ts, so local agents load without it", () => {
    const srcDir = join(__dirname, "..");
    const sourceFiles = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory())
          return entry.name === "__tests__" ? [] : sourceFiles(path);
        return entry.name.endsWith(".ts") ? [path] : [];
      });
    // Value imports and re-exports, bare side-effect imports and require().
    const valueImport =
      /(?:import|export)\s+(?!type\s)[^;]*?from\s+["']@mastra\/client-js["']|import\s*["']@mastra\/client-js["']|require\(\s*["']@mastra\/client-js["']\s*\)/;
    // The remote capability probe in mastra.ts loads MastraClient on demand. It
    // only runs for remote agents, which already need @mastra/client-js.
    const dynamicImport = /import\(\s*["']@mastra\/client-js["']\s*\)/;
    const probeFile = join(srcDir, "mastra.ts");

    const offenders = sourceFiles(srcDir).filter((file) => {
      const source = readFileSync(file, "utf8");
      return (
        valueImport.test(source) ||
        (file !== probeFile && dynamicImport.test(source))
      );
    });

    expect(offenders).toEqual([]);
  });
});
