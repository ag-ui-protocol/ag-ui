import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Rolldown } from "tsdown";
import { expect, it } from "vitest";
import { guardedSdkStdinFix } from "../../tsdown.config";

it.each(["entry", "declaration"])(
  "fails the build visibly if the pinned SDK %s drifts",
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "agui-sdk-build-guard-"));
    try {
      const sdk = join(directory, "@openai/codex-sdk");
      await mkdir(join(sdk, "dist"), { recursive: true });
      await writeFile(
        join(sdk, "package.json"),
        JSON.stringify({ version: "0.167.1", type: "module" }),
      );
      const entry =
        mode === "entry"
          ? join(directory, "renamed-entry.js")
          : join(sdk, "dist/index.js");
      await writeFile(
        entry,
        mode === "entry"
          ? "export const version = 1;"
          : "export function write(child, args) {\n    child.stdin.write(args.input);\n}",
      );
      const build = async () => {
        const bundle = await Rolldown.rolldown({
          input: entry,
          plugins: [guardedSdkStdinFix()],
        });
        try {
          await bundle.generate({ format: "esm" });
        } finally {
          await bundle.close();
        }
      };
      await expect(build()).rejects.toThrow(
        mode === "entry"
          ? "entry was not patched"
          : "Reassess the Codex SDK stdin fix",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
