import {
  mkdtemp,
  mkdir,
  chmod,
  symlink,
  copyFile,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodex, type CodexClient } from "../sdk";

const directories: string[] = [];
const clients: CodexClient[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    await Promise.all(clients.splice(0).map((client) => client.dispose?.()));
  } finally {
    await Promise.all(
      directories
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  }
});
async function client(onError?: (error: unknown) => void) {
  const directory = await mkdtemp(join(tmpdir(), "ag-ui-codex-sdk-"));
  directories.push(directory);
  const codex = await createCodex(
    {
      codexPathOverride: resolve("examples/testing/codex-exec.mjs"),
      env: {
        PATH: process.env.PATH ?? "",
        CODEX_TEST_MODE: "1",
        CODEX_FIXTURE_DIR: directory,
      },
    },
    onError,
  );
  clients.push(codex);
  return { codex, directory };
}

describe.each(["normal", "ESM-scoped"])(
  "the installed official SDK with %s TMPDIR",
  (scope) => {
    let temporaryRoot: string;
    beforeEach(async () => {
      temporaryRoot = await mkdtemp(join(tmpdir(), "ag-ui-codex-tmp-root-"));
      directories.push(temporaryRoot);
      if (scope === "ESM-scoped") {
        await writeFile(
          join(temporaryRoot, "package.json"),
          JSON.stringify({ type: "module" }),
        );
      }
      for (const name of ["TMPDIR", "TMP", "TEMP"])
        vi.stubEnv(name, temporaryRoot);
    });
    it("rejects public fixture directories and symlinked invocation records", async () => {
      const { codex, directory } = await client();
      const drain = async () => {
        for await (const event of (
          await codex.startThread().runStreamed("Hello")
        ).events)
          void event;
      };
      await chmod(directory, 0o777);
      await expect(drain()).rejects.toThrow();
      await chmod(directory, 0o700);
      const victim = join(directory, "victim");
      await writeFile(victim, "unchanged");
      await symlink(victim, join(directory, "invocation.json"));
      await expect(drain()).rejects.toThrow();
      expect(await readFile(victim, "utf8")).toBe("unchanged");
    });
    it.skipIf(process.getuid?.() === 0)(
      "reports file removal failure without rejecting confirmed process cleanup",
      async () => {
        const diagnostics = vi.fn();
        const { codex } = await client(diagnostics);
        for await (const event of (
          await codex.startThread().runStreamed("Hello")
        ).events)
          void event;
        const name = (await readdir(temporaryRoot)).find((entry) =>
          entry.startsWith("ag-ui-codex-process-"),
        );
        if (!name) throw new Error("Missing private launcher directory");
        const directory = join(temporaryRoot, name);
        const locked = join(directory, "locked");
        await mkdir(locked);
        await writeFile(join(locked, "file"), "fixture");
        await chmod(locked, 0o000);
        try {
          await expect(codex.dispose?.()).resolves.toBeUndefined();
          expect(diagnostics).toHaveBeenCalledOnce();
        } finally {
          await chmod(locked, 0o700);
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
    it("launches lazily and resumes the native conversation with fresh input", async () => {
      const { codex, directory } = await client();
      const first = codex.startThread({ sandboxMode: "read-only" });
      const events = (await first.runStreamed("My name is Alice")).events;
      for await (const event of events) expect(event.type).toBeTypeOf("string");
      expect(first.id).toBeTruthy();
      const second = codex.resumeThread(first.id ?? "");
      const replies: string[] = [];
      for await (const event of (await second.runStreamed("What is my name?"))
        .events) {
        if (
          event.type === "item.completed" &&
          event.item.type === "agent_message"
        )
          replies.push(event.item.text);
      }
      expect(replies).toEqual(["Your name is Alice."]);
      const invocation = JSON.parse(
        await readFile(join(directory, "invocation.json"), "utf8"),
      );
      expect(invocation.args).toContain("resume");
      expect(invocation.args).toContain(first.id);
      expect(invocation.prompt).toBe("What is my name?");
      expect(
        (await readdir(temporaryRoot)).some((name) =>
          name.startsWith("ag-ui-codex-process-"),
        ),
      ).toBe(true);
      const signals = vi.spyOn(process, "kill");
      try {
        await codex.dispose?.();
        expect(signals).not.toHaveBeenCalled();
      } finally {
        signals.mockRestore();
      }
      expect(
        (await readdir(temporaryRoot)).some((name) =>
          name.startsWith("ag-ui-codex-process-"),
        ),
      ).toBe(false);
    });
    it("terminates its controlled child on abort", async () => {
      const { codex, directory } = await client();
      const controller = new AbortController();
      const events = (
        await codex
          .startThread()
          .runStreamed("[fixture:hang]", { signal: controller.signal })
      ).events;
      const started = await events.next();
      expect(started.value?.type).toBe("thread.started");
      const { pid } = JSON.parse(
        await readFile(join(directory, "invocation.json"), "utf8"),
      );
      controller.abort();
      try {
        for await (const _event of events) {
          void _event;
        }
      } catch {}
      await expect
        .poll(
          () => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 3000 },
        )
        .toBe(false);
    });
    it("reports malformed JSON and a nonzero exit after completion", async () => {
      const { codex } = await client();
      for (const prompt of ["[fixture:malformed]", "[fixture:late-error]"]) {
        const drain = async () => {
          for await (const _event of (
            await codex.startThread().runStreamed(prompt)
          ).events) {
            void _event;
          }
        };
        await expect(drain()).rejects.toThrow();
      }
    });
  },
);

it("launches with a Node executable path containing spaces and no inherited PATH", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-ui-codex-node-space-"));
  directories.push(directory);
  const node = join(directory, "node with spaces");
  await copyFile(process.execPath, node);
  await chmod(node, 0o700);
  const executable = join(directory, "native.sh");
  await writeFile(
    executable,
    `#!/bin/sh
while read line; do :; done
printf '%s\\n' '{"type":"thread.started","thread_id":"space"}' '{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":0,"cached_input_tokens":0,"cache_write_input_tokens":0,"reasoning_output_tokens":0}}'
`,
    { mode: 0o700 },
  );
  const script = `import { CodexAgentAdapter } from ${JSON.stringify(resolve("dist/index.mjs"))};
const agent = new CodexAgentAdapter({codexOptions:{env:{},codexPathOverride:${JSON.stringify(executable)}}});
let failed = false; agent.subscribe({onRunErrorEvent(){failed=true;}});
agent.addMessage({id:'u',role:'user',content:'Hello'}); await agent.runAgent();
if(failed) throw new Error('Space-path launch failed');`;
  await new Promise<void>((resolveRun, reject) =>
    execFile(
      node,
      ["--input-type=module", "-e", script],
      { timeout: 10000 },
      (error) => (error ? reject(error) : resolveRun()),
    ),
  );
});
