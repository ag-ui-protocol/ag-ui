import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import ts from "typescript";
import pkg from "../../package.json";

/**
 * Regression guard for the optional `@mastra/client-js` peer (#3425).
 *
 * The published declarations import `MastraClient` for remote agents. Without
 * the peer, that import is unresolved and acts as `any` under `skipLibCheck`,
 * which would let the constructor's `agent` accept anything. Each test installs
 * the packed package next to its required dependencies only, then typechecks
 * the consumers below against it.
 */
const PACKAGE_DIR = join(__dirname, "..", "..");

const optionalPeers = pkg.peerDependenciesMeta as Record<
  string,
  { optional?: boolean }
>;
const REQUIRED = [
  ...Object.keys(pkg.dependencies),
  ...Object.keys(pkg.peerDependencies).filter(
    (name) => !optionalPeers[name]?.optional,
  ),
];

const LOCAL_CONSUMER = `
import { MastraAgent } from "@ag-ui/mastra";
import type { Agent } from "@mastra/core/agent";
declare const local: Agent;
new MastraAgent({ agent: local });
// @ts-expect-error a number is not a Mastra agent
new MastraAgent({ agent: 42 });
`;

const REMOTE_CONSUMER = `
import { MastraAgent } from "@ag-ui/mastra";
import { MastraClient } from "@mastra/client-js";
const client = new MastraClient({ baseUrl: "http://localhost:4111" });
new MastraAgent({ agent: client.getAgent("weather") });
`;

const COMPILER_OPTIONS: ts.CompilerOptions = {
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  types: [],
};

let packDir: string;
let tarball: string;

/** A consumer project with the packed package, the required dependencies and `extra`. */
function installConsumer(extra: string[]): string {
  const dir = mkdtempSync(join(packDir, "consumer-"));
  const installed = join(dir, "node_modules", "@ag-ui", "mastra");
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    tarball,
    "-C",
    installed,
    "--strip-components=1",
  ]);
  for (const name of [...REQUIRED, ...extra]) {
    const link = join(dir, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(PACKAGE_DIR, "node_modules", name), link, "junction");
  }
  writeFileSync(join(dir, "local.mts"), LOCAL_CONSUMER);
  writeFileSync(join(dir, "local.cts"), LOCAL_CONSUMER);
  writeFileSync(join(dir, "remote.mts"), REMOTE_CONSUMER);
  return dir;
}

function typeErrors(dir: string, files: string[]): string[] {
  const program = ts.createProgram(
    files.map((file) => join(dir, file)),
    COMPILER_OPTIONS,
  );
  return ts
    .getPreEmitDiagnostics(program)
    .map(
      (d) =>
        `${d.file ? basename(d.file.fileName) : ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
    );
}

describe("packed declarations and the optional @mastra/client-js peer", () => {
  beforeAll(() => {
    if (!existsSync(join(PACKAGE_DIR, "dist", "index.d.ts"))) {
      throw new Error(
        "Build @ag-ui/mastra first: this test checks the packed package.",
      );
    }
    packDir = mkdtempSync(join(tmpdir(), "ag-ui-mastra-packed-"));
    // pnpm rewrites `workspace:*` to real versions when packing; it prints the tarball path last.
    const output = execFileSync(
      "pnpm",
      ["pack", "--pack-destination", packDir],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
      },
    );
    tarball = join(packDir, basename(output.trim().split("\n").pop()!));
  }, 60_000);

  afterAll(() => {
    if (packDir) rmSync(packDir, { recursive: true, force: true });
  });

  it("keeps the local agent type strict when the peer is not installed", () => {
    const dir = installConsumer([]);
    // The peer must really be out of reach of the packed declarations.
    const fromPackage = join(
      dir,
      "node_modules",
      "@ag-ui",
      "mastra",
      "dist",
      "index.d.ts",
    );
    expect(
      ts.resolveModuleName(
        "@mastra/client-js",
        fromPackage,
        COMPILER_OPTIONS,
        ts.sys,
      ).resolvedModule,
    ).toBeUndefined();

    expect(typeErrors(dir, ["local.mts", "local.cts"])).toEqual([]);
  }, 60_000);

  it("accepts remote agents once the peer is installed", () => {
    const dir = installConsumer(["@mastra/client-js"]);
    expect(typeErrors(dir, ["local.mts", "remote.mts"])).toEqual([]);
  }, 60_000);
});
