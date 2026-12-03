import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

async function supervisor(groupState?: "Z" | "S" | "unreadable") {
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    connected: true,
    send: vi.fn(),
    unref: vi.fn(),
  });
  const owner = Object.assign(new EventEmitter(), { end: vi.fn() });
  const status: { code?: number } = {};
  const signals = vi.fn((pid: number, signal: number) => {
    expect(pid).toBe(-42);
    expect(signal).toBe(0);
    if (!groupState) throw Object.assign(new Error("Gone"), { code: "ESRCH" });
  });
  const host = Object.assign(new EventEmitter(), {
    platform: "linux",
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
          readdirSync: () => ["1", "43"],
          readFileSync(path: string) {
            if (path === "/fixture/config")
              return JSON.stringify({
                executable: "/fixture/native",
                args: [],
                socketPath: "/fixture/socket",
              });
            if (path === "/proc/1/stat") return "1 (init) S 0 1 1 0";
            if (path === "/proc/43/stat")
              return `43 (orphan) ${groupState} 1 42 42 0`;
            throw new Error(`Unexpected file ${path}`);
          },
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
  return { child, owner, status, signals };
}

it.each([0, 7])(
  "waits for IPC closure after exit before publishing native status %i",
  async (code) => {
    const { child, owner, status, signals } = await supervisor();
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

it.each(["Z", "S", "unreadable"] satisfies ("Z" | "S" | "unreadable")[])(
  "classifies remaining group members in state %s without signalling them",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status } = await supervisor(state);
      child.emit("message", { type: "native-exit", code: 0 });
      child.emit("close", 0, null);
      vi.advanceTimersByTime(2500);
      expect(owner.end).toHaveBeenCalledWith(
        state === "Z" ? "clean\n" : "failed\n",
      );
      expect(status.code).toBe(state === "Z" ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["Z", "S", "unreadable"] satisfies ("Z" | "S" | "unreadable")[])(
  "finishes a late close after the cleanup deadline for group state %s",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status } = await supervisor(state);
      owner.emit("data", Buffer.from("stop\n"));
      vi.advanceTimersByTime(2500);
      if (state === "Z") expect(owner.end).not.toHaveBeenCalled();
      else expect(owner.end).toHaveBeenCalledWith("failed\n");
      child.emit("message", { type: "native-exit", code: 0 });
      child.emit("close", 0, null);
      vi.advanceTimersByTime(10);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith(
        state === "Z" ? "clean\n" : "failed\n",
      );
      expect(status.code).toBe(state === "Z" ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  },
);
