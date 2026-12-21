// Pins what the release, preview and e2e workflows keep apart: caches, build
// code, publishing identities and data from other runs.

import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseYaml, runStep, stepNamed } from "./lib/workflow-model.mjs";

const load = (file: string) =>
  parseYaml(readFileSync(join(".github/workflows", file), "utf8"));
const publishWorkflow = load("publish-release.yml");
const prepareWorkflow = load("prepare-release.yml");

const stepsUsing = (job: any, action: string): any[] =>
  job.steps.filter((s: any) => String(s.uses ?? "").startsWith(`${action}@`));

// A scratch directory with a `bin` for fake tools, removed after `body`.
function withSandbox<T>(body: (dir: string, bin: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "release-isolation-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    return body(dir, bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A fake tool that appends its arguments, as one JSON line, to `<name>.log`.
function fakeTool(dir: string, bin: string, name: string, body = "") {
  const log = join(dir, `${name}.log`);
  writeFileSync(log, "");
  writeFileSync(
    join(bin, name),
    `#!${process.execPath}
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
${body}
`,
  );
  chmodSync(join(bin, name), 0o755);
  return (): string[][] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
}

// ------------------------------------------------------------- caches

test("no release job restores or saves a uv cache", () => {
  for (const [name, job] of [
    ["build", publishWorkflow.jobs.build],
    ["publish", publishWorkflow.jobs.publish],
    ["create-release-pr", prepareWorkflow.jobs["create-release-pr"]],
  ] as const) {
    const uv = stepsUsing(job, "astral-sh/setup-uv");
    assert.equal(uv.length, 1, name);
    // setup-uv's default is `auto`, which is on for GitHub-hosted runners.
    assert.equal(uv[0].with["enable-cache"], false, name);
  }
});

test("the Maven publish job starts from a cold dependency cache", () => {
  const java = stepsUsing(
    publishWorkflow.jobs["publish-maven"],
    "actions/setup-java",
  );
  assert.equal(java.length, 1);
  assert.equal(java[0].with.cache, undefined);
  // The deployment settings on the same step must survive.
  assert.equal(java[0].with["server-id"], "central");
  assert.equal(java[0].with["gpg-passphrase"], "MAVEN_GPG_PASSPHRASE");
});

// ----------------------------------------------------- NuGet signing

test("the NuGet signing tool is installed at an exact version", () => {
  const { run } = stepNamed(
    publishWorkflow.jobs["publish-dotnet"],
    "Author-sign packages (Azure Key Vault)",
  );
  const installs = run.match(/^\s*dotnet tool install .*$/gm);
  assert.equal(installs?.length, 1);
  assert.match(
    installs[0],
    /^\s*dotnet tool install --global NuGetKeyVaultSignTool --version \d+\.\d+\.\d+$/,
  );
});

test("every NuGet package must carry the expected signing certificate", () => {
  const job = publishWorkflow.jobs["publish-dotnet"];
  const step = stepNamed(job, "Verify packages are signed");
  // Rejects whatever is not pinned, as `dotnet nuget verify` does (NU3034).
  const verify = `process.exit(args.includes("--certificate-fingerprint") ? 1 : 0);`;
  withSandbox((dir, bin) => {
    mkdirSync(join(dir, "artifacts/nuget"), { recursive: true });
    for (const name of ["A.1.0.0", "B.1.0.0"])
      writeFileSync(join(dir, `artifacts/nuget/${name}.nupkg`), "");
    const run = () =>
      runStep(step, {}, { workflow: publishWorkflow, job, bin, cwd: dir });
    const calls = fakeTool(dir, bin, "dotnet");
    assert.equal(run().status, 0);
    assert.equal(calls().length, 2);
    for (const [i, name] of ["A.1.0.0", "B.1.0.0"].entries()) {
      const args = calls()[i];
      assert.deepEqual(args.slice(0, 5), [
        "nuget",
        "verify",
        `artifacts/nuget/${name}.nupkg`,
        "--all",
        "--certificate-fingerprint",
      ]);
      assert.match(args[5], /^[0-9A-F]{64}$/);
      assert.equal(args.length, 6);
    }
    fakeTool(dir, bin, "dotnet", verify);
    assert.notEqual(run().status, 0, "a different signer stops the release");
  });
});
