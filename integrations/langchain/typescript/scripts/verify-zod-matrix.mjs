// Proves the built @ag-ui/langchain installs and runs under both zod majors it
// declares as a peer, across the @langchain/core range it accepts. Each cell
// packs the package with its @ag-ui siblings, installs it next to a pinned zod
// and @langchain/core, and runs a LangChainAgent with a scripted chain. The
// tool schema is checked the way a model sees it (convertToOpenAITool, which is
// what bindTools runs), because a schema LangChain can't read turns into a tool
// with no arguments without any error.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SDK_DIR = resolve(PACKAGE_DIR, "../../../sdks/typescript/packages");
// The peer floors, current 3.x/0.3 lines and 4.x/1.x, and the cross pairs the
// ranges allow (zod 4 with @langchain/core 0.3 nests zod 3 under core).
const CELLS = [
  { zod: "3.25.67", langchainCore: "0.3.0" },
  { zod: "3.25.67", langchainCore: "0.3" },
  { zod: "3.25.67", langchainCore: "1" },
  { zod: "4", langchainCore: "0.3.0" },
  { zod: "4", langchainCore: "0.3" },
  { zod: "4", langchainCore: "1" },
];

const SMOKE = `
import { verifyEvents } from "@ag-ui/client";
import { LangChainAgent } from "@ag-ui/langchain";
import { AIMessageChunk } from "@langchain/core/messages";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { lastValueFrom, toArray } from "rxjs";

const fail = (m) => { throw new Error("langchain: " + m); };
let toolSeen;
const agent = new LangChainAgent({
  chainFn: async ({ tools }) => {
    toolSeen = tools[0];
    return ReadableStream.from([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ id: "call_1", name: "get_weather", args: '{"city":"Oslo"}', index: 0, type: "tool_call_chunk" }],
      }),
    ]);
  },
});
const events = await lastValueFrom(
  agent
    .run({
      threadId: "t",
      runId: "r",
      state: {},
      context: [],
      forwardedProps: {},
      messages: [{ id: "u1", role: "user", content: "weather in Oslo" }],
      tools: [{
        name: "get_weather",
        description: "Weather for a city",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      }],
    })
    .pipe(verifyEvents(false), toArray()),
);
if (!toolSeen) fail("the chain got no tools");
const parameters = convertToOpenAITool(toolSeen).function.parameters;
if (parameters?.properties?.city?.type !== "string") fail("bindTools lost the tool schema: " + JSON.stringify(parameters));
let rejected = false;
try { await toolSeen.invoke({ city: 1 }); } catch { rejected = true; }
if (!rejected) fail("tool accepted invalid input");
const types = events.map((e) => e.type);
for (const type of ["RUN_STARTED", "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "RUN_FINISHED"]) {
  if (!types.includes(type)) fail("missing " + type + " in " + types.join(" "));
}
console.log("langchain agent: ok (" + types.join(" ") + ")");
`;

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });

const packDir = mkdtempSync(join(tmpdir(), "agui-langchain-zod-"));
try {
  // pnpm, not npm: siblings are `workspace:*`, which only pnpm rewrites when packing.
  const pack = (dir) =>
    basename(
      execFileSync("pnpm", ["pack", "--pack-destination", packDir], { cwd: dir, encoding: "utf8" })
        .trim()
        .split("\n")
        .pop(),
    );
  const tarballs = {
    "@ag-ui/langchain": pack(PACKAGE_DIR),
    ...Object.fromEntries(["core", "proto", "encoder", "client"].map((name) => [`@ag-ui/${name}`, pack(join(SDK_DIR, name))])),
  };

  for (const cell of CELLS) {
    const consumer = mkdtempSync(join(tmpdir(), `agui-langchain-zod-${cell.zod.replace(/[^0-9]/g, "")}-`));
    try {
      writeFileSync(
        join(consumer, "package.json"),
        JSON.stringify(
          {
            name: "agui-langchain-zod-consumer",
            private: true,
            type: "module",
            dependencies: {
              ...Object.fromEntries(Object.entries(tarballs).map(([name, file]) => [name, `file:${join(packDir, file)}`])),
              "@langchain/core": cell.langchainCore,
              rxjs: "7.8.1",
              zod: cell.zod,
            },
          },
          null,
          2,
        ),
      );
      writeFileSync(join(consumer, "smoke.mjs"), SMOKE);
      // No --legacy-peer-deps: the install itself is what the peer range must allow.
      run("npm", ["install", "--no-audit", "--no-fund"], consumer);
      const version = (name) =>
        execFileSync("node", ["-p", `require('${name}/package.json').version`], { cwd: consumer, encoding: "utf8" }).trim();
      // The peer guarantee: @ag-ui/langchain builds its schemas with the application's zod.
      const zodFrom = (from) =>
        execFileSync(
          "node",
          ["-p", `require("fs").realpathSync(require.resolve("zod/package.json", { paths: [${from}] }))`],
          { cwd: consumer, encoding: "utf8" },
        ).trim();
      if (zodFrom(`require.resolve("@ag-ui/langchain/package.json")`) !== zodFrom(`process.cwd()`)) {
        throw new Error("@ag-ui/langchain resolved a different zod than the application");
      }
      console.log(`\n== zod@${version("zod")}, @langchain/core@${version("@langchain/core")} ==`);
      run("node", ["smoke.mjs"], consumer);
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  }
} finally {
  rmSync(packDir, { recursive: true, force: true });
}
