import { routeProtocolFixture } from "../../../../scripts/local-browser/policy.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Runs protocol-check-scenarios.spec.ts in a real browser through the shared
// fixture and checks each scenario's verdict. The scenarios can't assert their
// own failure: the fixture's check runs after the test body, and Playwright's
// test.fail() would skip it.

const here = fileURLToPath(new URL(".", import.meta.url));
const e2eRoot = fileURLToPath(new URL("..", import.meta.url));

type Result = { title: string; status: string; error: string };

function runScenarios(args: string[] = []): Result[] {
  // The report goes to a file: in CI, Playwright also prints to stdout.
  const directory = mkdtempSync(join(tmpdir(), "protocol-check-"));
  const reportFile = join(directory, "report.json");
  try {
    const run = spawnSync(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "-c",
        `${here}playwright.config.ts`,
        "--reporter=json",
        ...args,
      ],
      {
        cwd: e2eRoot,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile },
      },
    );
    if (run.error) throw run.error;
    if (run.signal || !existsSync(reportFile)) {
      throw new Error(
        `Playwright wrote no report:\n${run.stdout}\n${run.stderr}`,
      );
    }
    const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
      errors: Array<{ message?: string }>;
      suites: Array<{
        specs: Array<{
          title: string;
          tests: Array<{
            results: Array<{
              status: string;
              errors: Array<{ message?: string }>;
            }>;
          }>;
        }>;
      }>;
    };
    if (report.errors.length) {
      throw new Error(report.errors.map((error) => error.message).join("\n"));
    }
    const results = report.suites.flatMap((suite) =>
      suite.specs.map((spec): Result => {
        const results = spec.tests[0]?.results ?? [];
        const result = results[results.length - 1];
        return {
          title: spec.title,
          status: result?.status ?? "missing",
          error: (result?.errors ?? []).map((e) => e.message ?? "").join("\n"),
        };
      }),
    );
    const expectedStatus =
      !args.includes("--list") &&
      results.some((result) => result.status === "failed")
        ? 1
        : 0;
    assert.equal(
      run.status,
      expectedStatus,
      `Unexpected Playwright exit status:\n${run.stdout}\n${run.stderr}`,
    );
    return results;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the shared fixture judges each prompt and each cancellation on its own", () => {
  if (routeProtocolFixture()) return;
  const missingRun = /prompt 2 of 2 got no run of its own/;
  const expected = new Map<string, RegExp | null>([
    ["fresh-runs", null],
    ["extra-runs-then-empty", missingRun],
    ["replayed-run", missingRun],
    [
      "cancel-after-undeclared",
      /run r2 .*RUN_STARTED\.protocolVersion is undefined/,
    ],
    ["cancel-only", null],
    ["cancel-mid-event", null],
    ["reader-cancel", null],
    ["overlapping-replay", missingRun],
  ]);
  const selected =
    process.env.AGUI_LOCAL_BROWSER_CONTAINER === "1"
      ? process.env.AGUI_PROTOCOL_FIXTURE_CASE
      : undefined;
  const filter = selected
    ? ["--grep", `(?:^| )${selected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`]
    : [];
  if (selected) {
    const matches = runScenarios([...filter, "--list", "--pass-with-no-tests"]);
    assert.deepEqual(
      matches.map(({ title }) => title),
      [selected],
      `Expected one exact scenario titled "${selected}", discovered ${matches.length}`,
    );
  }
  const results = runScenarios(filter);
  if (selected) {
    assert.deepEqual(
      results.map(({ title }) => title),
      [selected],
    );
  } else {
    assert.equal(results.length, expected.size);
    assert.deepEqual(
      new Set(results.map(({ title }) => title.split(":")[0])),
      new Set(expected.keys()),
    );
  }
  for (const { title, status, error } of results) {
    const name = title.split(":")[0];
    assert.ok(expected.has(name), `Unexpected scenario: ${title}`);
    const failure = expected.get(name);
    assert.equal(status, failure ? "failed" : "passed", `${title}: ${error}`);
    if (failure) assert.match(error, failure, title);
    if (process.env.AGUI_LOCAL_BROWSER_CONTAINER === "1")
      console.log(`Verified scenario: ${title}`);
  }
});
