#!/usr/bin/env node

const { spawn } = require("node:child_process");
const { realpathSync } = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

const root = realpathSync.native(path.resolve(__dirname, "../../.."));
const ports = [9999, 8032, Number(process.env.AIMOCK_PORT ?? 5555)];
const live = process.env.BYTEPLUS_BROWSER_LIVE_TESTS === "1";

async function checkPort(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", () =>
      reject(
        new Error(
          `Port ${port} is unavailable; no existing service was stopped`,
        ),
      ),
    );
    server.listen(port, resolve);
  });
  await new Promise((resolve) => server.close(resolve));
}

async function main() {
  const shutdown = new AbortController();
  let service;
  let tests;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    tests?.kill("SIGTERM");
    // Only the process group created by this launcher is stopped.
    if (Number.isInteger(service?.pid) && service.pid > 0) {
      try {
        process.kill(-service.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  };
  const interrupted = () => {
    process.exitCode = 1;
    shutdown.abort(new Error("BytePlus browser lane interrupted"));
    cleanup();
  };
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  try {
    const fakeSetting = process.env.BYTEPLUS_MANAGED_AGENTS_FAKE;
    if (fakeSetting !== undefined && fakeSetting !== (live ? "0" : "1")) {
      throw new Error("Conflicting BytePlus modes; explicitly select fake mode or opt into live browser tests");
    }
    // Child output is intentionally suppressed. Validate this here so a safe,
    // actionable configuration error is not reduced to "service exited".
    const authSecret = process.env.BYTEPLUS_DOJO_AUTH_SECRET;
    if ((live || authSecret) && (!authSecret || authSecret.length < 32)) {
      throw new Error("BYTEPLUS_DOJO_AUTH_SECRET must contain at least 32 characters");
    }
    if (live && (!process.env.BYTEPLUS_PROJECT?.trim() || !process.env.ARK_API_KEY?.trim() ||
        !process.env.BYTEPLUS_MANAGED_AGENT_IDS?.trim() || !process.env.BYTEPLUS_ENVIRONMENT_ID?.trim())) {
      throw new Error("Live browser tests require an explicit project, existing resources and server-side credentials");
    }
    let playwrightCli;
    try {
      playwrightCli = realpathSync.native(require.resolve("@playwright/test/cli", {
        paths: [path.join(root, "apps/dojo/e2e")],
      }));
    } catch {
      throw new Error(
        "Install the existing apps/dojo/e2e dependencies and Chromium before running this browser lane",
      );
    }
    for (const port of ports) {
      await checkPort(port);
      shutdown.signal.throwIfAborted();
    }
    service = spawn(
      process.execPath,
      [
        "apps/dojo/scripts/run-dojo-everything.js",
        "--only",
        "byteplus-managed-agents-typescript,dojo-dev",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          BYTEPLUS_MANAGED_AGENTS_FAKE: live ? "0" : "1",
          NX_DAEMON: "false",
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    service.once("error", () => {
      shutdown.abort(new Error("Demo service failed to start"));
    });
    for (const stream of [service.stdout, service.stderr]) {
      let pendingLine = "";
      stream.on("data", (chunk) => {
        pendingLine = (pendingLine + chunk).slice(-24000);
        const lines = pendingLine.split("\n");
        pendingLine = lines.pop();
        for (const line of lines) {
          const session = line.match(/BytePlus example session: (sesn-[a-zA-Z0-9_-]+)/);
          if (session) console.log(`BytePlus browser session: ${session[1]}`);
        }
      });
    }
    const deadline = Date.now() + 120000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      shutdown.signal.throwIfAborted();
      if (service.exitCode !== null || service.signalCode)
        throw new Error("Demo service exited during startup");
      const request = new AbortController();
      const abortRequest = () => request.abort();
      shutdown.signal.addEventListener("abort", abortRequest, { once: true });
      const timeout = setTimeout(abortRequest, 5000);
      try {
        const response = await fetch(
          "http://localhost:9999/byteplus-managed-agents-typescript/feature/agentic_chat",
          {
            signal: request.signal,
          },
        );
        ready = response.ok;
        await response.body?.cancel();
      } catch {
        shutdown.signal.throwIfAborted();
        // The development server may still be compiling its first page.
      } finally {
        clearTimeout(timeout);
        shutdown.signal.removeEventListener("abort", abortRequest);
      }
      if (!ready) await delay(250, undefined, { signal: shutdown.signal });
    }
    shutdown.signal.throwIfAborted();
    if (!ready) throw new Error("Demo startup timed out");
    tests = spawn(
      process.execPath,
      [
        playwrightCli,
        "test",
        live ? "tests/byteplusManagedAgentsTypescriptTests/features.live.spec.ts" :
          "tests/byteplusManagedAgentsTypescriptTests/features.spec.ts",
        "--workers=1",
        "--retries=0",
        "--reporter=line",
        ...process.argv.slice(2),
      ],
      {
        cwd: path.join(root, "apps/dojo/e2e"),
        env: {
          ...process.env,
          BYTEPLUS_MANAGED_AGENTS_FAKE: live ? "0" : "1",
          BASE_URL: "http://localhost:9999",
        },
        stdio: "inherit",
      },
    );
    const code = await new Promise((resolve, reject) => {
      tests.once("error", () => reject(new Error("Browser tests failed to start")));
      tests.once("exit", (code) => resolve(code ?? 1));
    });
    shutdown.signal.throwIfAborted();
    process.exitCode = code;
  } catch (error) {
    process.exitCode = 1;
    if (shutdown.signal.aborted) throw shutdown.signal.reason;
    throw error;
  } finally {
    cleanup();
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
