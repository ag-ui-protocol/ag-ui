import { createRequire } from "node:module";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { CodexOptions, Thread, ThreadOptions } from "@openai/codex-sdk";

export type CodexThread = Pick<Thread, "id" | "runStreamed">;
export interface CodexClient {
  startThread(options?: ThreadOptions): CodexThread;
  resumeThread(id: string, options?: ThreadOptions): CodexThread;
  dispose?: () => Promise<void>;
}
const localRequire = createRequire(
  typeof __filename === "string" ? __filename : import.meta.url,
);

export async function createCodex(
  options: CodexOptions,
  onError?: (error: unknown) => void,
): Promise<CodexClient> {
  if (process.platform === "win32")
    throw new Error(
      "Codex process supervision currently requires a POSIX host.",
    );
  const { Codex } = await import("@openai/codex-sdk");
  const packageRoot = dirname(
    localRequire.resolve("@ag-ui/codex-sdk/package.json"),
  );
  const executable = options.codexPathOverride ?? process.execPath;
  const args = options.codexPathOverride
    ? []
    : [
        join(
          dirname(localRequire.resolve("@openai/codex/package.json")),
          "bin/codex.js",
        ),
      ];
  const directory = await mkdtemp(join(tmpdir(), "ag-ui-codex-process-"));
  const socketPath = join(directory, "owner.sock");
  const config = join(directory, "launch.json");
  const launcher = join(directory, "codex-launch");
  const script = join(directory, "launcher.cjs");
  const sockets = new Set<Socket>();
  const completions: Promise<void>[] = [];
  let disposing = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    let reply = "";
    const completion = new Promise<void>((resolve, reject) => {
      socket.on("data", (bytes: Buffer) => {
        reply += bytes.toString("utf8");
        if (reply.length > 64)
          socket.destroy(new Error("Invalid cleanup handshake."));
      });
      socket.once("error", reject);
      socket.once("close", () => {
        sockets.delete(socket);
        if (reply === "clean\n") resolve();
        else
          reject(
            new Error(
              "Codex supervisor lost ownership before confirming cleanup.",
            ),
          );
      });
    });
    void completion.catch(() => {});
    completions.push(completion);
    if (disposing) socket.end("stop\n");
  });
  try {
    const source = await readFile(
      join(packageRoot, "dist/process-launcher.js"),
      "utf8",
    );
    await writeFile(script, source, { mode: 0o600 });
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
    );
    await chmod(launcher, 0o700);
    await writeFile(config, JSON.stringify({ executable, args, socketPath }), {
      mode: 0o600,
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env))
    if (value !== undefined) environment[key] = value;
  environment.AG_UI_CODEX_LAUNCH = config;
  const codex = new Codex({
    ...options,
    env: environment,
    codexPathOverride: launcher,
  });
  let disposal: Promise<void> | undefined;
  async function cleanup() {
    disposing = true;
    for (const socket of sockets) socket.write("stop\n");
    const closed = new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failed = false;
    try {
      await Promise.race([
        (async () => {
          await closed;
          await Promise.all(completions);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error("Codex process cleanup exceeded its deadline.")),
            5000,
          );
        }),
      ]);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      const removal = rm(directory, { recursive: true, force: true });
      await removal.catch((error: unknown) => {
        if (!failed) {
          try {
            void Promise.resolve(onError?.(error)).catch(() => {});
          } catch {}
        }
      });
    }
  }
  return {
    startThread: (threadOptions) => codex.startThread(threadOptions),
    resumeThread: (id, threadOptions) => codex.resumeThread(id, threadOptions),
    dispose() {
      return (disposal ??= cleanup());
    },
  };
}
