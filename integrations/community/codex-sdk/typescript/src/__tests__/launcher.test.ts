import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

type GroupState =
  | "Z"
  | "S"
  | "unreadable"
  | "inaccessible"
  | "oversized"
  | "non-linux"
  | "EPERM"
  | undefined;

async function supervisor(groupState?: GroupState) {
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    connected: true,
    send: vi.fn(),
    unref: vi.fn(),
    channel: { unref: vi.fn() },
  });
  const owner = Object.assign(new EventEmitter(), { end: vi.fn() });
  const status: { code?: number } = {};
  const signals = vi.fn((pid: number, signal: number) => {
    expect(pid).toBe(-42);
    expect(signal).toBe(0);
    if (groupState === "EPERM")
      throw Object.assign(new Error("Denied"), { code: "EPERM" });
    if (!groupState) throw Object.assign(new Error("Gone"), { code: "ESRCH" });
  });
  const host = Object.assign(new EventEmitter(), {
    env: { AG_UI_CODEX_LAUNCH: "/fixture/config" },
    argv: ["node", "launcher"],
    execPath: "/fixture/node",
    kill: signals,
  });
  Object.defineProperty(host, "platform", {
    get: () => (groupState === "non-linux" ? "darwin" : "linux"),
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
          readdirSync: () =>
            groupState === "oversized"
              ? Array.from({ length: 10001 }, (_, i) => String(i))
              : ["1", "43"],
          readFileSync(path: string) {
            if (path === "/fixture/config")
              return JSON.stringify({
                executable: "/fixture/native",
                args: [],
                socketPath: "/fixture/socket",
              });
            if (path === "/proc/1/stat") return "1 (init) S 0 1 1 0";
            if (path === "/proc/43/stat") {
              if (groupState === "inaccessible")
                throw Object.assign(new Error("Denied"), { code: "EACCES" });
              return `43 (orphan) ${groupState} 1 42 42 0`;
            }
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
  return {
    child,
    owner,
    status,
    signals,
    setGroupState(value: GroupState) {
      groupState = value;
    },
  };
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
  "keeps a late close failed after the cleanup deadline for group state %s",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status } = await supervisor(state);
      owner.emit("data", Buffer.from("stop\n"));
      vi.advanceTimersByTime(2500);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
      child.emit("message", { type: "native-exit", code: 0 });
      child.emit("close", 0, null);
      vi.advanceTimersByTime(10);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
      expect(status.code).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

// Premise control: the deadline cannot defer its answer for child-close evidence.
it.each(["Z", undefined] satisfies GroupState[])(
  "returns bounded failure when close never arrives and group state is %s",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status, signals } = await supervisor(state);
      owner.emit("data", Buffer.from("stop\n"));
      vi.advanceTimersByTime(2500);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
      expect(status.code).toBe(1);
      expect(child.unref).toHaveBeenCalledOnce();
      expect(child.channel.unref).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      const probes = signals.mock.calls.length;
      vi.advanceTimersByTime(60000);
      expect(signals).toHaveBeenCalledTimes(probes);
      expect(owner.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  "S",
  "unreadable",
  "inaccessible",
  "oversized",
  "non-linux",
] satisfies GroupState[])(
  "cannot restart cleanup after deadline when zombie evidence changes to %s",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status, signals, setGroupState } =
        await supervisor("Z");
      owner.emit("data", Buffer.from("stop\n"));
      vi.advanceTimersByTime(2500);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
      setGroupState(state);
      const probes = signals.mock.calls.length;
      child.emit("message", { type: "native-exit", code: 0 });
      child.emit("close", 0, null);
      owner.emit("data", Buffer.from("stop\n"));
      child.emit("error", new Error("Late owned IPC error"));
      vi.advanceTimersByTime(60000);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
      expect(status.code).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(signals).toHaveBeenCalledTimes(probes);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("exits the failed real controller even while its owned child withholds close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agui-deadline-"));
  const socketPath = join(directory, "owner.sock");
  const preload = join(directory, "preload.cjs");
  const fixture = join(directory, "owned.cjs");
  const config = join(directory, "config.json");
  const stopped = join(directory, "stopped");
  // An actual child/IPC handle, isolated to this launch. It ignores stop but
  // exits on ownership disconnect; the watchdog also bounds a broken test.
  await writeFile(
    fixture,
    `
    const fs=require('node:fs');
    process.on('message',()=>{});
    process.on('disconnect',()=>{fs.writeFileSync(${JSON.stringify(stopped)},'disconnected');process.exit(0);});
    setTimeout(()=>process.exit(2),7000);
  `,
  );
  await writeFile(
    preload,
    `
    const cp=require('node:child_process');
    const spawn=cp.spawn;
    cp.spawn=(executable,args,options)=>spawn(executable,[${JSON.stringify(fixture)}],options);
  `,
  );
  await writeFile(
    config,
    JSON.stringify({ executable: process.execPath, args: [], socketPath }),
  );
  let reply = "";
  const server = createServer((socket) => {
    socket.on("data", (bytes) => {
      reply += bytes.toString();
    });
    socket.write("stop\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const controller = spawn(
    process.execPath,
    ["--require", preload, resolve("dist/process-launcher.js")],
    {
      env: { ...process.env, AG_UI_CODEX_LAUNCH: config },
      stdio: "ignore",
    },
  );
  const exited = new Promise<number | null>((resolve, reject) => {
    controller.once("error", reject);
    controller.once("exit", resolve);
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      exited,
      new Promise<string>((resolve) => {
        timeout = setTimeout(() => resolve("still alive"), 4500);
      }),
    ]);
    expect(reply).toBe("failed\n");
    expect(outcome).toBe(1);
    // Wait for the owned fixture's disconnect handler, without signalling IDs.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        (await readFile(stopped, "utf8").catch(() => null)) === "disconnected"
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await readFile(stopped, "utf8")).toBe("disconnected");
  } finally {
    if (timeout) clearTimeout(timeout);
    if (controller.exitCode === null && controller.signalCode === null)
      controller.kill("SIGKILL");
    await exited;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);

it.each([undefined, "Z"] satisfies GroupState[])(
  "accepts close and cleanup proof before the deadline with state %s",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status } = await supervisor(state);
      owner.emit("data", Buffer.from("stop\n"));
      vi.advanceTimersByTime(2499);
      child.emit("message", { type: "native-exit", code: 0 });
      child.emit("close", 0, null);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("clean\n");
      expect(status.code).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60000);
      expect(owner.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  "inaccessible",
  "oversized",
  "non-linux",
  "EPERM",
] satisfies GroupState[])(
  "fails closed at deadline when closed-child proof is %s",
  async (state) => {
    vi.useFakeTimers();
    try {
      const { child, owner, status } = await supervisor(state);
      child.emit("message", { type: "native-exit", code: 0 });
      child.emit("close", 0, null);
      expect(owner.end).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2500);
      expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
      expect(status.code).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("reevaluates uncertain group proof once at deadline after timely close", async () => {
  vi.useFakeTimers();
  try {
    const { child, owner, status, setGroupState } =
      await supervisor("inaccessible");
    child.emit("message", { type: "native-exit", code: 0 });
    child.emit("close", 0, null);
    expect(owner.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2499);
    setGroupState("Z");
    vi.advanceTimersByTime(1);
    expect(owner.end).toHaveBeenCalledExactlyOnceWith("clean\n");
    expect(status.code).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("bounds a spawn error without child close and preserves its failed outcome", async () => {
  vi.useFakeTimers();
  try {
    const { child, owner, status } = await supervisor();
    child.emit("error", new Error("spawn failed"));
    vi.advanceTimersByTime(2500);
    expect(owner.end).toHaveBeenCalledExactlyOnceWith("failed\n");
    expect(status.code).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    child.emit("close", -2, null);
    vi.advanceTimersByTime(60000);
    expect(owner.end).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
