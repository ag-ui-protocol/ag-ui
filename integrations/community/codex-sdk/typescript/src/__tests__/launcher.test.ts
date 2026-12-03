import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it.each([0, 7])(
  "waits for IPC closure after exit before publishing native status %i",
  async (code) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 42,
      connected: true,
      send: vi.fn(),
      unref: vi.fn(),
    });
    const owner = Object.assign(new EventEmitter(), { end: vi.fn() });
    const status: { code?: number } = {};
    const signals = vi.fn(() => {
      throw Object.assign(new Error("Gone"), { code: "ESRCH" });
    });
    const host = Object.assign(new EventEmitter(), {
      env: { AG_UI_CODEX_LAUNCH: "/fixture/config" },
      argv: ["node", "launcher"],
      execPath: "/fixture/node",
      kill: signals,
    });
    Object.defineProperty(host, "exitCode", {
      get: () => status.code,
      set: (value: number) => {
        status.code = value;
      },
    });
    runInNewContext(await readFile("dist/process-launcher.js", "utf8"), {
      process: host,
      __filename: "/fixture/launcher.js",
      exports: {},
      Error,
      require(name: string) {
        if (name === "node:child_process") return { spawn: () => child };
        if (name === "node:fs")
          return {
            readFileSync: () =>
              JSON.stringify({
                executable: "/fixture/native",
                args: [],
                socketPath: "/fixture/socket",
              }),
          };
        if (name === "node:net") return { connect: () => owner };
        throw new Error(`Unexpected module ${name}`);
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
    owner.emit("connect");
    child.emit("exit", 0, null);
    expect(owner.end).not.toHaveBeenCalled();
    expect(status.code).toBeUndefined();
    child.emit("message", { type: "native-exit", code });
    child.emit("close", 0, null);
    expect(owner.end).toHaveBeenCalledWith("clean\n");
    expect(status.code).toBe(code);
    expect(signals).toHaveBeenCalledWith(-42, 0);
  },
);
