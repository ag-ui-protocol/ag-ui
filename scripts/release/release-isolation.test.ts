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
import {
  condition,
  parseYaml,
  render,
  runStep,
  stepNamed,
} from "./lib/workflow-model.mjs";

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

// ------------------------------------------------------- NuGet build

const NUGET_BUILD = "build-dotnet";
const CHECK_NUPKGS = "Check the NuGet package set";

test("NuGet packages are built and tested without any publishing identity", () => {
  const build = publishWorkflow.jobs[NUGET_BUILD];
  assert.ok(build, `missing ${NUGET_BUILD} job`);
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.equal(build.environment, undefined);
  assert.doesNotMatch(JSON.stringify(build), /secrets\.|id-token/);
  const commands = (job: any) =>
    job.steps.map((s: any) => s.run ?? "").join("\n");
  const projectCode =
    /dotnet (build|test|pack|restore|run|msbuild|publish)\b|pack-dotnet-packages/;
  assert.match(commands(build), /dotnet test/);
  assert.match(commands(build), /pack-dotnet-packages\.sh/);
  assert.doesNotMatch(
    commands(publishWorkflow.jobs["publish-dotnet"]),
    projectCode,
  );
  const upload = stepsUsing(build, "actions/upload-artifact")[0].with;
  const download = stepsUsing(
    publishWorkflow.jobs["publish-dotnet"],
    "actions/download-artifact",
  )[0].with;
  assert.equal(upload["if-no-files-found"], "error");
  assert.equal(download.name, upload.name);
  // The push step globs this directory.
  assert.equal(download.path, "artifacts/nuget");
});

test("the NuGet publish job takes exactly the detected packages", () => {
  const job = publishWorkflow.jobs["publish-dotnet"];
  const names = job.steps.map((s: any) => s.name);
  assert.ok(names.includes(CHECK_NUPKGS), `missing step ${CHECK_NUPKGS}`);
  assert.ok(
    names.indexOf(CHECK_NUPKGS) < names.indexOf("Azure login (OIDC)") &&
      names.indexOf(CHECK_NUPKGS) < names.indexOf("NuGet login"),
  );
  const step = stepNamed(job, CHECK_NUPKGS);
  const status = (files: string[]) =>
    withSandbox((dir, bin) => {
      writeFileSync(
        join(dir, "dotnet-packages.json"),
        JSON.stringify([
          { name: "AGUI.A", version: "1.0.0" },
          { name: "AGUI.B", version: "1.0.0-rc.1" },
        ]),
      );
      mkdirSync(join(dir, "artifacts/nuget"), { recursive: true });
      for (const f of files) writeFileSync(join(dir, "artifacts/nuget", f), "");
      return runStep(
        step,
        {},
        { workflow: publishWorkflow, job, bin, cwd: dir },
      ).status;
    });
  const both = ["AGUI.A.1.0.0.nupkg", "AGUI.B.1.0.0-rc.1.nupkg"];
  assert.equal(status(both), 0);
  assert.equal(status([...both, "AGUI.A.1.0.0.snupkg"]), 0);
  assert.equal(status(both.slice(1)), 1, "missing package");
  assert.equal(status([]), 1, "empty artifact");
  for (const extra of [
    "Other.1.0.0.nupkg",
    "AGUI.A.1.0.1.nupkg",
    "Other.1.0.0.snupkg",
    ".hidden.nupkg",
  ])
    assert.equal(status([...both, extra]), 1, extra);
});

test("a failed NuGet build stops the later lanes and is reported as a NuGet failure", () => {
  const outputs = {
    mode: "stable",
    dotnet_count: "1",
    java_count: "1",
    kotlin_count: "1",
    ts_count: "1",
    py_count: "0",
  };
  const ctx = (nugetBuild: string, nuget: string) => ({
    github: { event_name: "push" },
    inputs: {},
    needs: {
      build: { result: "success", outputs },
      "build-kotlin": { result: "success" },
      [NUGET_BUILD]: { result: nugetBuild },
      publish: { result: "success" },
      "publish-dotnet": { result: nuget },
      "publish-maven": { result: "success" },
      "publish-kotlin": { result: "success" },
    },
  });
  const { jobs } = publishWorkflow;
  assert.equal(condition(jobs["publish-dotnet"].if, ctx("success", "")), true);
  for (const result of ["failure", "cancelled", "skipped"])
    assert.equal(
      condition(jobs["publish-dotnet"].if, ctx(result, "")),
      false,
      result,
    );
  for (const name of [
    "publish-maven",
    "publish-kotlin",
    "cleanup-release-next",
  ]) {
    assert.ok(jobs[name].needs.includes(NUGET_BUILD), name);
    for (const result of ["success", "skipped"])
      assert.equal(condition(jobs[name].if, ctx(result, result)), true, name);
    for (const result of ["failure", "cancelled"])
      assert.equal(
        condition(jobs[name].if, ctx(result, "skipped")),
        false,
        name,
      );
  }
  assert.ok(jobs.notify.needs.includes(NUGET_BUILD));
  const reported = (c: any) =>
    render(
      stepNamed(jobs.notify, "Build release notification message").env
        .NUGET_BUILD_RESULT,
      c,
    );
  assert.equal(reported(ctx("failure", "skipped")), "failure");
  assert.equal(reported(ctx("cancelled", "skipped")), "cancelled");
  assert.equal(reported(ctx("success", "success")), "success");
  const early = ctx("skipped", "skipped");
  early.needs.build.result = "failure";
  assert.equal(reported(early), "failure");
});
