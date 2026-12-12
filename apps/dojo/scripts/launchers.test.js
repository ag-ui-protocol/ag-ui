const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { format } = require("node:util");
const vm = require("node:vm");

const byteplusName = "BytePlus Managed Agents (TypeScript)";
const liveEnv = {
  BYTEPLUS_PROJECT: "fixture-project",
  ARK_API_KEY: "fixture-credential-not-for-output",
  BYTEPLUS_DOJO_AUTH_SECRET: "fixture-auth-secret-not-for-output".repeat(2),
  BYTEPLUS_MANAGED_AGENT_IDS: '{"agentic_chat":"agent_fixture"}',
  BYTEPLUS_ENVIRONMENT_ID: "env_fixture",
};

// Execute the real CommonJS scripts, replacing all I/O boundaries. Unexpected
// imports fail closed so these tests cannot start services or access the network.
function loadLauncher(file, { env = {}, args = [], mocks = {}, globals = {} } = {}) {
  const proc = new EventEmitter();
  proc.env = { ...env };
  proc.argv = [process.execPath, file, ...args];
  proc.execPath = process.execPath;
  proc.exit = (code) => { proc.exitCode = code; };
  proc.kill = () => { throw new Error("Unexpected process kill"); };
  const output = [];
  const fixtureModule = { exports: {} };
  const dependencies = {
    path,
    "node:path": path,
    "node:crypto": { randomBytes: () => Buffer.alloc(32, 7) },
    child_process: { execSync: () => "/fixture/ag-ui" },
    ...mocks,
  };
  const requireMock = (id) => {
    if (!(id in dependencies)) throw new Error(`Unmocked dependency: ${id}`);
    return dependencies[id];
  };
  requireMock.resolve = () => "/fixture/playwright-cli.js";
  vm.runInNewContext(readFileSync(path.join(__dirname, file), "utf8"), {
    module: fixtureModule,
    require: requireMock,
    __dirname,
    process: proc,
    console: Object.fromEntries(["log", "warn", "error"].map(
      (level) => [level, (...values) => output.push(format(...values))],
    )),
    AbortController,
    ...globals,
  }, { filename: file });
  return { main: fixtureModule.exports.main, proc, output };
}

async function runServices({ env, args, fail = false } = {}) {
  const calls = [];
  const runtime = loadLauncher("run-dojo-everything.js", {
    env,
    args,
    mocks: {
      concurrently: (procs) => {
        calls.push(procs);
        return { result: fail ? Promise.reject({ procs, secret: liveEnv.ARK_API_KEY }) : Promise.resolve() };
      },
    },
  });
  await runtime.main();
  return { ...runtime, procs: calls[0] || [], calls };
}

test("default all-services skips unconfigured BytePlus and still launches other lanes", async () => {
  const run = await runServices();
  const names = Array.from(run.procs, (proc) => proc.name);
  assert.ok(names.includes("Dojo"));
  assert.ok(names.includes("Agno"));
  assert.ok(!names.includes(byteplusName));
  assert.equal(run.proc.exitCode, 0);
  assert.match(run.output.join("\n"), /Skipping unconfigured byteplus-managed-agents-typescript/);
});

test("missing or invalid BytePlus configuration skips by default and fails explicit selection before any launch", async () => {
  const configurations = Object.keys(liveEnv).filter((key) => key !== "BYTEPLUS_PROJECT").map(
    (key) => ({ ...liveEnv, [key]: "" }),
  );
  configurations.push(
    { ...liveEnv, BYTEPLUS_DOJO_AUTH_SECRET: "short" },
    ...['{"private":"fixture-sensitive-malformed', "[]", "{}", '{"unknown":"agent"}',
      '{"shared_state":"agent"}', '{"agentic_chat":42}'].map(
      (ids) => ({ ...liveEnv, BYTEPLUS_MANAGED_AGENT_IDS: ids }),
    ),
  );
  for (const env of configurations) {
    const defaultRun = await runServices({ env });
    assert.ok(!defaultRun.procs.some((proc) => proc.name === byteplusName));
    assert.ok(defaultRun.procs.some((proc) => proc.name === "Agno"));
    for (const flag of ["--only", "--include"]) {
      const explicit = await runServices({
        env, args: [flag, "agno,byteplus-managed-agents-typescript"],
      });
      assert.equal(explicit.calls.length, 0);
      assert.equal(explicit.proc.exitCode, 1);
      assert.match(explicit.output.join("\n"), /BytePlus requires/);
      assert.doesNotMatch(explicit.output.join("\n"), /fixture-sensitive|fixture-credential|fixture-auth/);
    }
  }
});

test("configured live selection keeps operator credentials and endpoint without injecting fake values", async () => {
  const env = {
    ...liveEnv,
    BYTEPLUS_MANAGED_AGENTS_FAKE: "0",
    BYTEPLUS_BROWSER_LIVE_TESTS: "1",
    BYTEPLUS_MANAGED_AGENTS_BASE_URL: "https://operator.example.test/api/v3",
  };
  for (const args of [[], ["--only", "byteplus-managed-agents-typescript,dojo-dev"]]) {
    const run = await runServices({ env, args });
    const server = run.procs.find((proc) => proc.name === byteplusName);
    assert.ok(server);
    // concurrently inherits operator env; no fake transport override is injected.
    for (const key of ["ARK_API_KEY", "BYTEPLUS_MANAGED_AGENTS_BASE_URL", "BYTEPLUS_MANAGED_AGENT_IDS"]) {
      assert.equal(server.env[key], undefined);
      assert.equal(run.proc.env[key], env[key]);
    }
    assert.equal(server.env.BYTEPLUS_DOJO_AUTH_SECRET, env.BYTEPLUS_DOJO_AUTH_SECRET);
  }
});

test("explicit fake mode supplies loopback fixtures and shares generated auth with Dojo", async () => {
  for (const args of [[], ["--only", "byteplus-managed-agents-typescript,dojo-dev"]]) {
    const run = await runServices({
      args,
      env: { ...liveEnv, BYTEPLUS_DOJO_AUTH_SECRET: "", BYTEPLUS_MANAGED_AGENTS_FAKE: "1", AIMOCK_PORT: "6000" },
    });
    const server = run.procs.find((proc) => proc.name === byteplusName);
    const dojo = run.procs.find((proc) => proc.name.startsWith("Dojo"));
    assert.equal(server.env.ARK_API_KEY, "byteplus-local-session-fake");
    assert.equal(server.env.BYTEPLUS_MANAGED_AGENTS_BASE_URL, "http://localhost:6000/byteplus/api/v3");
    assert.match(JSON.parse(server.env.BYTEPLUS_MANAGED_AGENT_IDS).agentic_chat, /^agent_byteplus_fake_/);
    assert.ok(server.env.BYTEPLUS_DOJO_AUTH_SECRET.length >= 32);
    assert.equal(dojo.env.BYTEPLUS_DOJO_AUTH_SECRET, server.env.BYTEPLUS_DOJO_AUTH_SECRET);
  }
});

test("excluded BytePlus is not validated, and conflicting selected modes never launch", async () => {
  const excluded = await runServices({
    args: ["--only", "agno,byteplus-managed-agents-typescript", "--exclude", "byteplus-managed-agents-typescript"],
  });
  assert.deepEqual(Array.from(excluded.procs, (proc) => proc.name), ["Agno"]);
  assert.equal(excluded.output.some((line) => line.includes("BytePlus")), false);
  const conflict = await runServices({
    env: { BYTEPLUS_MANAGED_AGENTS_FAKE: "1", BYTEPLUS_BROWSER_LIVE_TESTS: "1" },
  });
  assert.equal(conflict.calls.length, 0);
  assert.equal(conflict.proc.exitCode, 1);
});

test("dry-run and concurrent failure diagnostics do not expose credential values", async () => {
  const dry = await runServices({
    env: liveEnv,
    args: ["--dry-run", "--only", "byteplus-managed-agents-typescript"],
  });
  assert.equal(dry.calls.length, 0);
  assert.match(dry.output.join("\n"), /<redacted>/);
  const failed = await runServices({ env: liveEnv, fail: true });
  assert.equal(failed.proc.exitCode, 1);
  for (const run of [dry, failed]) {
    assert.doesNotMatch(run.output.join("\n"), /fixture-auth|fixture-credential/);
  }
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function browserFixture({ env = {}, ready = false, ignoreAbort = false, occupied = false } = {}) {
  const fetchEntered = deferred();
  const delayEntered = deferred();
  const testsStarted = deferred();
  const response = deferred();
  const retry = deferred();
  const timers = new Set();
  const spawns = [];
  const kills = [];
  const requests = [];
  const service = Object.assign(new EventEmitter(), {
    pid: 41001, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const tests = Object.assign(new EventEmitter(), {
    pid: 41002, kill: (signal) => kills.push([41002, signal]),
  });
  const runtime = loadLauncher("test-byteplus-managed-agents.js", {
    env,
    mocks: {
      "node:fs": { realpathSync: { native: (value) => value } },
      "node:net": {
        createServer: () => Object.assign(new EventEmitter(), {
          listen(port, callback) {
            if (occupied) this.emit("error", new Error("fixture occupied"));
            else callback();
          },
          close: (callback) => callback(),
        }),
      },
      "node:child_process": {
        spawn: (command, args, options) => {
          spawns.push({ command, args, options });
          if (spawns.length === 1) return service;
          testsStarted.resolve();
          return tests;
        },
      },
      "node:timers/promises": {
        setTimeout: (ms, value, { signal }) => {
          const abort = () => retry.reject(new Error("Retry aborted"));
          signal.addEventListener("abort", abort, { once: true });
          delayEntered.resolve();
          return retry.promise.finally(() => signal.removeEventListener("abort", abort));
        },
      },
    },
    globals: {
      Date: { now: () => 0 },
      setTimeout: (callback) => {
        const timer = { callback };
        timers.add(timer);
        return timer;
      },
      clearTimeout: (timer) => timers.delete(timer),
      fetch: (url, { signal }) => {
        requests.push(signal);
        const abort = () => response.reject(new Error("Fetch aborted"));
        if (!ignoreAbort) signal.addEventListener("abort", abort, { once: true });
        fetchEntered.resolve();
        if (ready) response.resolve({ ok: true });
        return response.promise.finally(() => signal.removeEventListener("abort", abort));
      },
    },
  });
  runtime.proc.kill = (pid, signal) => kills.push([pid, signal]);
  const outcome = runtime.main().then(() => null, (error) => error);
  const assertClean = () => {
    assert.equal(timers.size, 0);
    assert.equal(runtime.proc.listenerCount("SIGINT"), 0);
    assert.equal(runtime.proc.listenerCount("SIGTERM"), 0);
    assert.ok(kills.every(([pid]) => pid === -service.pid || pid === tests.pid));
  };
  return {
    ...runtime, outcome, fetchEntered, delayEntered, testsStarted,
    response, retry, timers, spawns, kills, requests, service, tests, assertClean,
  };
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} during readiness aborts the request and never spawns browser tests`, async () => {
    const fixture = browserFixture();
    await fixture.fetchEntered.promise;
    fixture.proc.emit(signal);
    const error = await fixture.outcome;
    assert.match(error.message, /interrupted/);
    assert.equal(fixture.requests[0].aborted, true);
    assert.equal(fixture.spawns.length, 1);
    assert.equal(fixture.proc.exitCode, 1);
    assert.deepEqual(fixture.kills, [[-fixture.service.pid, "SIGTERM"]]);
    fixture.assertClean();
  });

  test(`${signal} during retry delay cancels polling without launching tests`, async () => {
    const fixture = browserFixture();
    await fixture.fetchEntered.promise;
    fixture.response.resolve({ ok: false });
    await fixture.delayEntered.promise;
    fixture.proc.emit(signal);
    assert.match((await fixture.outcome).message, /interrupted/);
    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.spawns.length, 1);
    assert.equal(fixture.proc.exitCode, 1);
    fixture.assertClean();
  });
}

test("a late successful readiness response after interruption cannot start tests", async () => {
  const fixture = browserFixture({ ignoreAbort: true });
  await fixture.fetchEntered.promise;
  fixture.proc.emit("SIGINT");
  fixture.response.resolve({ ok: true });
  assert.match((await fixture.outcome).message, /interrupted/);
  assert.equal(fixture.spawns.length, 1);
  assert.equal(fixture.proc.exitCode, 1);
  fixture.assertClean();
});

test("interruption while tests run cannot be overwritten by their later zero exit", async () => {
  const fixture = browserFixture({ ready: true });
  await fixture.testsStarted.promise;
  fixture.proc.emit("SIGTERM");
  fixture.tests.emit("exit", 0);
  assert.match((await fixture.outcome).message, /interrupted/);
  assert.equal(fixture.proc.exitCode, 1);
  assert.deepEqual(fixture.kills, [[fixture.tests.pid, "SIGTERM"], [-fixture.service.pid, "SIGTERM"]]);
  fixture.assertClean();
});

test("successful fake and explicitly consented live browser lanes keep their selected mode and project", async () => {
  for (const env of [
    {},
    { BYTEPLUS_MANAGED_AGENTS_FAKE: "1", BYTEPLUS_DOJO_AUTH_SECRET: "" },
    { ...liveEnv, BYTEPLUS_BROWSER_LIVE_TESTS: "1", BYTEPLUS_MANAGED_AGENTS_FAKE: "0" },
    { ...liveEnv, BYTEPLUS_PROJECT: "other-explicit-project", BYTEPLUS_BROWSER_LIVE_TESTS: "1" },
  ]) {
    const fixture = browserFixture({ env, ready: true });
    await fixture.testsStarted.promise;
    fixture.tests.emit("exit", 0);
    assert.equal(await fixture.outcome, null);
    assert.equal(fixture.proc.exitCode, 0);
    const live = env.BYTEPLUS_BROWSER_LIVE_TESTS === "1";
    assert.equal(fixture.spawns[0].options.env.BYTEPLUS_MANAGED_AGENTS_FAKE, live ? "0" : "1");
    assert.equal(fixture.spawns[1].options.env.BYTEPLUS_MANAGED_AGENTS_FAKE, live ? "0" : "1");
    assert.equal(fixture.spawns[0].options.detached, true);
    assert.ok(fixture.spawns[1].args.some((arg) => arg.endsWith(live ? "features.live.spec.ts" : "features.spec.ts")));
    assert.equal(fixture.spawns[0].options.env.ARK_API_KEY, env.ARK_API_KEY);
    assert.equal(fixture.spawns[0].options.env.BYTEPLUS_PROJECT, env.BYTEPLUS_PROJECT);
    assert.deepEqual(fixture.kills, [[fixture.tests.pid, "SIGTERM"], [-fixture.service.pid, "SIGTERM"]]);
    fixture.assertClean();
  }
});

test("browser launcher reports missing or short auth secrets safely before starting services", async () => {
  for (const env of [
    ...[undefined, "", "private-short-secret"].map((secret) => ({
      ...liveEnv, BYTEPLUS_BROWSER_LIVE_TESTS: "1", BYTEPLUS_DOJO_AUTH_SECRET: secret,
    })),
    { BYTEPLUS_MANAGED_AGENTS_FAKE: "1", BYTEPLUS_DOJO_AUTH_SECRET: "private-short-secret" },
  ]) {
    const fixture = browserFixture({ env });
    const error = await fixture.outcome;
    assert.match(error.message, /BYTEPLUS_DOJO_AUTH_SECRET.*at least 32 characters/);
    assert.doesNotMatch([error.message, ...fixture.output].join("\n"), /private-short-secret|fixture-credential|fixture-auth/);
    assert.equal(fixture.proc.exitCode, 1);
    assert.equal(fixture.spawns.length, 0);
    assert.equal(fixture.requests.length, 0);
    assert.deepEqual(fixture.kills, []);
    fixture.assertClean();
  }
});

test("conflicting modes, incomplete live consent and occupied ports never launch or kill existing services", async () => {
  for (const options of [
    { env: { BYTEPLUS_MANAGED_AGENTS_FAKE: "0" } },
    { env: { BYTEPLUS_MANAGED_AGENTS_FAKE: "1", BYTEPLUS_BROWSER_LIVE_TESTS: "1" } },
    { env: { BYTEPLUS_BROWSER_LIVE_TESTS: "1" } },
    { env: { ...liveEnv, BYTEPLUS_BROWSER_LIVE_TESTS: "1", BYTEPLUS_PROJECT: "" } },
    { env: { ...liveEnv, BYTEPLUS_BROWSER_LIVE_TESTS: "1", BYTEPLUS_PROJECT: "   " } },
    { occupied: true },
  ]) {
    const fixture = browserFixture(options);
    assert.ok(await fixture.outcome);
    assert.equal(fixture.proc.exitCode, 1);
    assert.equal(fixture.spawns.length, 0);
    assert.deepEqual(fixture.kills, []);
    fixture.assertClean();
  }
});

test("service startup errors abort readiness and failure paths do not dump raw service output", async () => {
  const fixture = browserFixture();
  await fixture.fetchEntered.promise;
  fixture.service.stderr.emit("data", `untrusted error with ${liveEnv.ARK_API_KEY}\n`);
  fixture.service.stdout.emit("data", "BytePlus example session: sesn-fixture\n");
  fixture.service.emit("error", new Error(`spawn error with ${liveEnv.ARK_API_KEY}`));
  assert.match((await fixture.outcome).message, /Demo service failed to start/);
  assert.equal(fixture.proc.exitCode, 1);
  assert.equal(fixture.spawns.length, 1);
  assert.match(fixture.output.join("\n"), /BytePlus browser session: sesn-fixture/);
  assert.doesNotMatch(fixture.output.join("\n"), /fixture-credential|untrusted error/);
  fixture.assertClean();
});
