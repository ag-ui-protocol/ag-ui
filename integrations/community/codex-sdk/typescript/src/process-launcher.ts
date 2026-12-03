#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { connect } from "node:net";

const configPath = process.env.AG_UI_CODEX_LAUNCH;
if (!configPath) throw new Error("Missing Codex launch configuration.");
const config: { executable: string; args: string[]; socketPath: string } =
  JSON.parse(readFileSync(configPath, "utf8"));

function onlyZombiesRemain(group: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const entries = readdirSync("/proc");
    if (entries.length > 10000) return false;
    let found = false;
    for (const pid of entries) {
      if (!/^\d+$/.test(pid)) continue;
      let stat: string;
      try {
        stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          continue;
        return false;
      }
      const fields = stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/);
      const processGroup = Number(fields[2]);
      if (fields.length < 3 || !Number.isSafeInteger(processGroup))
        return false;
      if (processGroup !== group) continue;
      if (fields[0] !== "Z") return false;
      found = true;
    }
    return found;
  } catch {
    return false;
  }
}

if (process.argv[2] === "--owned-group") {
  const environment = { ...process.env };
  delete environment.AG_UI_CODEX_LAUNCH;
  let stopping = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const killGroup = () => process.kill(-process.pid, "SIGKILL");
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // This process remains the group leader until its final group-wide kill.
    process.kill(-process.pid, "SIGTERM");
    escalation = setTimeout(killGroup, 1000);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("message", stop);
  process.on("disconnect", stop);
  const native = spawn(
    config.executable,
    [...config.args, ...process.argv.slice(3)],
    { env: environment, stdio: "inherit" },
  );
  const finished = (code: number) => {
    if (escalation) clearTimeout(escalation);
    if (process.connected)
      process.send?.({ type: "native-exit", code }, killGroup);
    else killGroup();
  };
  native.once("error", () => finished(1));
  native.once("exit", (code, signal) => finished(signal ? 1 : (code ?? 1)));
} else {
  let child: ChildProcess | undefined;
  let nativeCode: number | undefined;
  let childClosed = false;
  let stopping = false;
  let finished = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const owner = connect(config.socketPath);
  function groupExists() {
    if (child?.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH")
        return false;
      throw error;
    }
  }
  function finish(clean: boolean) {
    if (finished) return;
    if (clean && child && !childClosed) return;
    finished = true;
    process.exitCode = clean ? (nativeCode ?? 1) : 1;
    if (deadline) clearTimeout(deadline);
    if (poll) clearInterval(poll);
    owner.end(clean ? "clean\n" : "failed\n");
    if (!clean) {
      process.exitCode = 1;
      child?.unref();
    }
  }
  function stop() {
    stopping = true;
    if (!child || finished) return;
    if (child.connected) child.send("stop", () => {});
    deadline ??= setTimeout(
      () =>
        finish(
          !groupExists() ||
            (child?.pid !== undefined && onlyZombiesRemain(child.pid)),
        ),
      2500,
    );
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, stop);
  owner.on("data", () => stop());
  owner.on("error", () => {
    process.exitCode = 1;
    if (child) stop();
  });
  owner.on("close", () => {
    if (!finished && child) stop();
  });
  owner.once("connect", () => {
    if (stopping) {
      finish(true);
      return;
    }
    child = spawn(
      process.execPath,
      [__filename, "--owned-group", ...process.argv.slice(2)],
      { stdio: ["inherit", "inherit", "inherit", "ipc"], detached: true },
    );
    child.on("message", (message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        "type" in message &&
        message.type === "native-exit" &&
        "code" in message &&
        typeof message.code === "number"
      )
        nativeCode = message.code;
    });
    child.once("error", () => {
      process.exitCode = 1;
      finish(true);
    });
    child.once("close", () => {
      childClosed = true;
      if (finished) return;
      if (!groupExists()) {
        finish(true);
        return;
      }
      poll = setInterval(() => {
        if (
          !groupExists() ||
          (child?.pid !== undefined && onlyZombiesRemain(child.pid))
        )
          finish(true);
      }, 10);
      deadline ??= setTimeout(
        () =>
          finish(
            !groupExists() ||
              (child?.pid !== undefined && onlyZombiesRemain(child.pid)),
          ),
        2500,
      );
    });
  });
}
