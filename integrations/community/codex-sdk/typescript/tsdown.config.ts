import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineConfig } from "tsdown";

export function guardedSdkStdinFix() {
  let applied = false;
  return {
    name: "codex-sdk-stdin-error-handler",
    buildStart() {
      applied = false;
    },
    buildEnd(error?: Error) {
      if (!error && !applied)
        throw new Error(
          "The pinned Codex SDK entry was not patched. Reassess its build entry before proceeding.",
        );
    },
    transform(code: string, id: string) {
      if (!id.endsWith("/@openai/codex-sdk/dist/index.js")) return;
      const manifest = JSON.parse(
        readFileSync(join(dirname(id), "../package.json"), "utf8"),
      );
      const write = "    child.stdin.write(args.input);";
      const declaration = "    let spawnError = null;";
      if (
        manifest.version !== "0.167.1" ||
        code.split(write).length !== 2 ||
        code.split(declaration).length !== 2 ||
        code.indexOf(declaration) > code.indexOf(write) ||
        code.includes('child.stdin.on("error"')
      ) {
        throw new Error(
          "Reassess the Codex SDK stdin fix before changing its pinned version or source.",
        );
      }
      applied = true;
      return code.replace(
        write,
        `    child.stdin.on("error", (error) => {
      spawnError = error;
      try { if (!child.killed) child.kill(); } catch {}
    });
${write}`,
      );
    },
  };
}

export default defineConfig([
  {
    entry: ["src/index.ts"],
    noExternal: ["@openai/codex-sdk"],
    inlineOnly: ["@openai/codex-sdk"],
    plugins: [guardedSdkStdinFix()],
    format: ["cjs", "esm"],
    dts: true,
    exports: true,
    fixedExtension: false,
    sourcemap: true,
    clean: true,
    platform: "node",
  },
  {
    noExternal: ["@openai/codex-sdk"],
    inlineOnly: ["@openai/codex-sdk"],
    plugins: [guardedSdkStdinFix()],
    entry: {
      "examples/server": "examples/server.ts",
    },
    format: ["cjs"],
    dts: false,
    fixedExtension: false,
    clean: false,
    platform: "node",
  },
  {
    entry: { "process-launcher": "src/process-launcher.ts" },
    format: ["cjs"],
    dts: false,
    fixedExtension: false,
    clean: false,
    platform: "node",
  },
]);
