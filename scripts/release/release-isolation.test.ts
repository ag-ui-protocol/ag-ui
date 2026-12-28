// Pins what the release, preview and e2e workflows keep apart: caches, build
// code, publishing identities and data from other runs.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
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
  runJob,
  runStep,
  stepNamed,
} from "./lib/workflow-model.mjs";

const load = (file: string) =>
  parseYaml(readFileSync(join(".github/workflows", file), "utf8"));
const publishWorkflow = load("publish-release.yml");
const prepareWorkflow = load("prepare-release.yml");
const previewWorkflow = load("publish-python-preview.yml");
const e2eWorkflow = load("dojo-e2e.yml");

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

// --------------------------------------------------- Python preview

const PREVIEW_PACKAGES = [
  "ag_ui_protocol",
  "ag_ui_langgraph",
  "ag_ui_crewai",
  "ag_ui_agent_spec",
  "ag_ui_adk",
  "ag_ui_strands",
];

// File name -> archive members, as `uv build` lays out the preview packages.
type Dist = Record<string, [path: string, text: string][]>;
function previewDist(version = "0.0.0.dev1"): Dist {
  const dist: Dist = {};
  for (const name of PREVIEW_PACKAGES) {
    const id = `${name}-${version}`;
    const metadata = `Metadata-Version: 2.4\nName: ${name.replaceAll("_", "-")}\nVersion: ${version}\n\nVersion: text\n`;
    dist[`${id}-py3-none-any.whl`] = [[`${id}.dist-info/METADATA`, metadata]];
    dist[`${id}.tar.gz`] = [
      [`${id}/PKG-INFO`, metadata],
      [`${id}/src/${name}.egg-info/PKG-INFO`, metadata],
    ];
  }
  return dist;
}

const WRITE_DIST = `
import io, json, sys, tarfile, zipfile
for name, members in json.load(sys.stdin).items():
    if name.endswith(".whl"):
        with zipfile.ZipFile(name, "w") as z:
            for path, text in members:
                z.writestr(path, text)
    else:
        with tarfile.open(name, "w:gz") as t:
            for path, text in members:
                info = tarfile.TarInfo(path)
                info.size = len(text)
                t.addfile(info, io.BytesIO(text.encode()))
`;

// Runs the preview job for a build of `contributor:topic`, whose artifact names
// a different pull request and commit, and returns the comment that is posted.
function runPreview(
  pulls: object[],
  version = "0.0.0.dev1",
  dist = previewDist(),
) {
  const job = previewWorkflow.jobs.publish;
  return withSandbox((dir, bin) => {
    mkdirSync(join(dir, "pr-metadata"));
    mkdirSync(join(dir, "dist-preview"));
    execFileSync("python3", ["-c", WRITE_DIST], {
      cwd: join(dir, "dist-preview"),
      input: JSON.stringify(dist),
    });
    writeFileSync(join(dir, "pr-metadata/pr-number"), "999\n");
    writeFileSync(join(dir, "pr-metadata/version"), `${version}\n`);
    writeFileSync(join(dir, "pr-metadata/sha"), `${"b".repeat(40)}\n`);
    const gh = fakeTool(
      dir,
      bin,
      "gh",
      `process.stdout.write(${JSON.stringify(JSON.stringify(pulls))});`,
    );
    const uv = fakeTool(dir, bin, "uv");
    const comments: any[] = [];
    const run = runJob(
      previewWorkflow,
      job,
      {
        github: {
          repository: "ag-ui-protocol/ag-ui",
          token: "job-token",
          event: {
            workflow_run: {
              id: 1,
              head_sha: "a".repeat(40),
              head_branch: "topic",
              head_repository: { full_name: "contributor/ag-ui" },
            },
          },
        },
      },
      {
        bin,
        cwd: dir,
        uses: (step: any) => {
          if (step.with.body) comments.push(step.with);
        },
        jobConditionEvaluatedByCaller: true,
      },
    );
    return { run, comments, gh: gh(), uv: uv() };
  });
}

const pull = (number: number, sha: string, repo: string | null) => ({
  number,
  head: { sha, repo: repo && { full_name: repo } },
});

test("the preview comment goes to the pull request that was built, not one the artifact names", () => {
  const { run, comments, gh, uv } = runPreview([
    pull(44, "c".repeat(40), "contributor/ag-ui"),
    pull(43, "a".repeat(40), null),
    pull(42, "a".repeat(40), "contributor/ag-ui"),
    pull(41, "a".repeat(40), "contributor/other"),
  ]);
  assert.equal(run.status, "success");
  assert.equal(comments.length, 1);
  assert.equal(String(comments[0]["issue-number"]), "42");
  assert.match(comments[0].body, new RegExp(`_Commit: ${"a".repeat(40)}_`));
  assert.deepEqual(gh, [
    [
      "api",
      "--method",
      "GET",
      "repos/ag-ui-protocol/ag-ui/pulls",
      "-f",
      "state=all",
      "-f",
      "head=contributor:topic",
    ],
  ]);
  assert.deepEqual(uv, [
    [
      "publish",
      "--trusted-publishing",
      "always",
      "--publish-url",
      "https://test.pypi.org/legacy/",
      "--check-url",
      "https://test.pypi.org/simple/",
      ...Object.keys(previewDist())
        .map((f) => `dist-preview/${f}`)
        .sort(),
    ],
  ]);
});

test("only a successful pull request build is published as a preview", () => {
  const starts = (conclusion: string, event: string) =>
    condition(previewWorkflow.jobs.publish.if, {
      github: { event: { workflow_run: { conclusion, event } } },
    });
  assert.equal(starts("success", "pull_request"), true);
  assert.equal(starts("failure", "pull_request"), false);
  assert.equal(starts("success", "push"), false);
});

test("a preview publishes only the expected packages at the validated version", () => {
  const wheel = "ag_ui_protocol-0.0.0.dev1-py3-none-any.whl";
  const sdist = "ag_ui_protocol-0.0.0.dev1.tar.gz";
  const meta = "ag_ui_protocol-0.0.0.dev1.dist-info/METADATA";
  const info = "ag_ui_protocol-0.0.0.dev1/PKG-INFO";
  const good = "Name: ag-ui-protocol\nVersion: 0.0.0.dev1\n";
  const missing = previewDist();
  delete missing[sdist];
  const bad: Record<string, Dist> = {
    "missing file": missing,
    "other version": {
      ...previewDist(),
      "ag_ui_protocol-99.0.0-py3-none-any.whl": [[meta, good]],
    },
    "other project": {
      ...previewDist(),
      "other-0.0.0.dev1.tar.gz": [["other-0.0.0.dev1/PKG-INFO", good]],
    },
    "wheel holds another version": {
      ...previewDist(),
      [wheel]: [[meta, "Name: ag-ui-protocol\nVersion: 99.0.0\n"]],
    },
    "sdist holds another project": {
      ...previewDist(),
      [sdist]: [[info, "Name: other\nVersion: 0.0.0.dev1\n"]],
    },
    "two versions": {
      ...previewDist(),
      [wheel]: [[meta, `${good}Version: 99.0.0\n`]],
    },
    "no metadata": { ...previewDist(), [wheel]: [["other", good]] },
    "second metadata directory": {
      ...previewDist(),
      [wheel]: [
        [meta, good],
        ["other-1.0.0.dist-info/METADATA", "Name: other\nVersion: 1.0.0\n"],
      ],
    },
  };
  for (const [name, dist] of Object.entries(bad)) {
    const { run, comments, uv } = runPreview(
      [pull(42, "a".repeat(40), "contributor/ag-ui")],
      "0.0.0.dev1",
      dist,
    );
    assert.deepEqual(uv, [], name);
    assert.equal(run.status, "failure", name);
    assert.match(comments[0].body, /Publish Failed/, name);
  }
});

test("the preview's uv instructions take the core SDK and each integration from TestPyPI", () => {
  const { comments } = runPreview([
    pull(42, "a".repeat(40), "contributor/ag-ui"),
  ]);
  const { body } = comments[0];
  const names = PREVIEW_PACKAGES.map((n) =>
    /adk|strands/.test(n) ? n : n.replaceAll("_", "-"),
  );
  for (const name of names)
    assert.match(body, new RegExp(`^\s*${name} = \{ index = "testpypi" \}$`, "m"));
  // `--index` takes a URL or a path, never the name of a configured index.
  assert.doesNotMatch(body, /uv add .*--index/);
  // An explicit index does not serve a dependency's own dependencies.
  const core = "uv add 'ag-ui-protocol==0.0.0.dev1'";
  assert.deepEqual(
    body.match(/^\s*uv add .*$/gm).map((c: string) => c.trim()),
    [core, ...names.slice(1).map((n) => `${core} '${n}==0.0.0.dev1'`)],
  );
});

test("the preview comment still finds a pull request that has moved on", () => {
  const { comments } = runPreview([
    pull(44, "c".repeat(40), "contributor/ag-ui"),
  ]);
  assert.equal(String(comments[0]["issue-number"]), "44");
});

test("a preview with no matching pull request publishes nothing", () => {
  const { run, uv } = runPreview([
    pull(41, "a".repeat(40), "contributor/other"),
  ]);
  assert.equal(run.status, "failure");
  assert.deepEqual(uv, []);
});

test("a bad preview version publishes nothing and is reported on the right pull request", () => {
  const { run, comments, uv } = runPreview(
    [pull(42, "a".repeat(40), "contributor/ag-ui")],
    "1.0.0",
  );
  assert.equal(run.status, "failure");
  assert.deepEqual(uv, []);
  assert.equal(comments.length, 1);
  assert.equal(String(comments[0]["issue-number"]), "42");
  assert.match(comments[0].body, /Publish Failed/);
});

test("the preview's pip instructions take only the preview package from TestPyPI", () => {
  const { comments } = runPreview([
    pull(42, "a".repeat(40), "contributor/ag-ui"),
  ]);
  const commands = comments[0].body
    .replace(/\\\n\s*/g, " ")
    .match(/^\s*pip install .*$/gm)
    .map((c: string) => c.trim());
  assert.deepEqual(commands, [
    "pip install --no-deps --index-url https://test.pypi.org/simple/ ag-ui-protocol==0.0.0.dev1",
    "pip install ag-ui-protocol==0.0.0.dev1",
  ]);
  assert.doesNotMatch(comments[0].body, /--extra-index-url/);
});

// -------------------------------------------------------------- e2e

test("the e2e jobs run the langroid lane on a mock key and hold no model key", () => {
  assert.equal(
    JSON.stringify([e2eWorkflow.env, e2eWorkflow.jobs]).match(
      /secrets\.\w+|secrets\[|toJSON\(secrets/i,
    )?.[0],
    undefined,
  );
  const job: any = Object.values(e2eWorkflow.jobs).find((j: any) =>
    j.steps?.some((s: any) => s.name === "write langroid env files"),
  );
  const step = stepNamed(job, "write langroid env files");
  withSandbox((dir, bin) => {
    const cwd = join(dir, step["working-directory"]);
    mkdirSync(cwd, { recursive: true });
    const run = runStep(
      step,
      { secrets: { OPENAI_API_KEY: "sk-from-secrets" } },
      { workflow: e2eWorkflow, job, bin, cwd: dir },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      readFileSync(join(cwd, ".env"), "utf8"),
      "OPENAI_API_KEY=sk-mock\n",
    );
  });
});

// ------------------------------------------------ changelog warning

test("the changelog warning keeps a multi-line reason inside one annotation", () => {
  const job = prepareWorkflow.jobs["create-release-pr"];
  const reason = "exit 1, 50% done\r\n::error::from the API";
  const run = runStep(
    stepNamed(job, "Warn on changelog generation failure"),
    { steps: { changelog: { outputs: { failure_reason: reason } } } },
    { workflow: prepareWorkflow, job },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(
    run.stdout,
    /^::warning title=[^\n]*::exit 1, 50%25 done%0D%0A::error::from the API — [^\n]*release PR\.\n$/,
  );
});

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

test("no release job restores or saves a Maven cache", () => {
  let checked = 0;
  for (const [name, job] of Object.entries<any>(publishWorkflow.jobs))
    for (const step of stepsUsing(job, "actions/setup-java")) {
      assert.equal(step.with.cache, undefined, name);
      checked++;
    }
  assert.ok(checked >= 2);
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
  assert.doesNotMatch(
    JSON.stringify([publishWorkflow.env, build]),
    /secrets\.|id-token/,
  );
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
    github: { event_name: "push", ref: "refs/heads/main" },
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

// ------------------------------------------------------ npm tarballs

const PACK_NPM = "Pack TypeScript packages";
const CHECK_NPM = "Check the npm tarballs";
const DEMO = { name: "@ag-ui/demo", version: "1.0.0-canary.1", path: "demo" };
const DEMO_TARBALL = "ag-ui-demo-1.0.0-canary.1.tgz";
const PUBLISH_NPM = {
  stable: {
    step: "Publish TypeScript packages (stable)",
    tag: "latest",
    build: {
      mode: "stable",
      ts_count: "1",
      ts_packages: JSON.stringify([DEMO]),
      ts_groups_json: JSON.stringify({ latest: [DEMO.name] }),
    },
  },
  prerelease: {
    step: "Publish TypeScript canary (prerelease)",
    tag: "canary",
    build: {
      mode: "prerelease",
      pre_ts_count: "1",
      pre_ts_packages_json: JSON.stringify([DEMO]),
      pre_ts_projects: DEMO.name,
    },
  },
} as const;

// A checkout with one package whose prepack script leaves `prepack-ran`, and
// a runner temp directory that holds its tarball. `npm view` always finds it.
function withNpmPackage<T>(
  body: (s: {
    dir: string;
    bin: string;
    tarballs: string;
    runnerTemp: string;
    prepackRan: () => boolean;
    clearMarker: () => void;
    npx: () => string[][];
  }) => T,
): T {
  return withSandbox((dir, bin) => {
    const marker = join(dir, "prepack-ran");
    mkdirSync(join(dir, DEMO.path));
    writeFileSync(
      join(dir, DEMO.path, "package.json"),
      JSON.stringify({
        name: DEMO.name,
        version: DEMO.version,
        scripts: { prepack: `touch '${marker}'` },
      }),
    );
    mkdirSync(join(dir, "scripts/package-licenses"), { recursive: true });
    writeFileSync(join(dir, "scripts/package-licenses/check.mjs"), "");
    const runnerTemp = join(dir, "runner-temp");
    const tarballs = join(runnerTemp, "npm-tarballs");
    mkdirSync(tarballs, { recursive: true });
    fakeTool(dir, bin, "npm", `console.log(${JSON.stringify(DEMO.version)});`);
    return body({
      dir,
      bin,
      tarballs,
      runnerTemp,
      prepackRan: () => existsSync(marker),
      clearMarker: () => rmSync(marker, { force: true }),
      npx: fakeTool(dir, bin, "npx"),
    });
  });
}

// A tarball with the given manifest, as `pnpm pack` lays it out.
function writeTarball(dir: string, file: string, manifest: object) {
  const root = mkdtempSync(join(dir, "tar-"));
  mkdirSync(join(root, "package"));
  writeFileSync(join(root, "package/package.json"), JSON.stringify(manifest));
  execFileSync("tar", ["-czf", file, "-C", root, "package"]);
}

for (const [mode, { step: name, tag, build }] of Object.entries(PUBLISH_NPM)) {
  test(`npm ${mode} publish uploads the built tarball and runs no package script`, () => {
    withNpmPackage((s) => {
      const file = join(s.tarballs, DEMO_TARBALL);
      writeTarball(s.dir, file, DEMO);
      const job = publishWorkflow.jobs.publish;
      const run = runStep(
        stepNamed(job, name),
        { needs: { build: { outputs: build } } },
        {
          workflow: publishWorkflow,
          job,
          bin: s.bin,
          cwd: s.dir,
          runnerTemp: s.runnerTemp,
          env: { GITHUB_ENV: join(s.dir, "github-env") },
        },
      );
      assert.equal(s.prepackRan(), false, "a package script ran");
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /::notice::PUBLISHED: @ag-ui\/demo@/);
      assert.deepEqual(s.npx(), [
        [
          "--yes",
          "npm@11.15.0",
          "publish",
          file,
          "--tag",
          tag,
          "--access",
          "public",
          "--provenance",
          "--ignore-scripts",
        ],
      ]);
    });
  });

  test(`npm ${mode} tarballs are packed by the build job and checked before publishing`, () => {
    withNpmPackage((s) => {
      const { build: buildJob, publish } = publishWorkflow.jobs;
      const outputs = build as Record<string, string>;
      const run = (job: any, step: string) =>
        runStep(
          stepNamed(job, step),
          {
            needs: { build: { outputs } },
            steps: {
              meta: { outputs: { mode } },
              detect_ts: { outputs: { packages: outputs.ts_packages } },
              pre_ts: {
                outputs: { packages_json: outputs.pre_ts_packages_json },
              },
            },
          },
          {
            workflow: publishWorkflow,
            job,
            bin: s.bin,
            cwd: s.dir,
            runnerTemp: s.runnerTemp,
          },
        );
      const file = join(s.tarballs, DEMO_TARBALL);
      assert.ok(
        buildJob.steps.some((x: any) => x.name === PACK_NPM),
        `missing step ${PACK_NPM}`,
      );
      assert.notEqual(run(publish, CHECK_NPM).status, 0, "no tarball");
      const packed = run(buildJob, PACK_NPM);
      assert.equal(packed.status, 0, packed.stderr);
      assert.ok(existsSync(file));
      assert.equal(s.prepackRan(), true, "package scripts still run in build");
      s.clearMarker();
      const checked = run(publish, CHECK_NPM);
      assert.equal(checked.status, 0, checked.stderr);
      assert.equal(s.prepackRan(), false);
      for (const wrong of [{ name: "@ag-ui/other" }, { version: "1.0.0" }]) {
        writeTarball(s.dir, file, { ...DEMO, ...wrong });
        assert.notEqual(
          run(publish, CHECK_NPM).status,
          0,
          JSON.stringify(wrong),
        );
      }
    });
  });
}

test("a conflict counts as published only when npm has the version", () => {
  const { step: name, build } = PUBLISH_NPM.stable;
  const job = publishWorkflow.jobs.publish;
  // One visibility attempt, so the failing case does not wait.
  const workflow = {
    ...publishWorkflow,
    env: { ...publishWorkflow.env, NPM_VISIBILITY_ATTEMPTS: "1" },
  };
  const publish = (error: string, visible: string) =>
    withNpmPackage((s) => {
      writeTarball(s.dir, join(s.tarballs, DEMO_TARBALL), DEMO);
      fakeTool(
        s.dir,
        s.bin,
        "npx",
        `console.error(${JSON.stringify(error)}); process.exit(1);`,
      );
      fakeTool(
        s.dir,
        s.bin,
        "npm",
        `process.stdout.write(${JSON.stringify(visible)});`,
      );
      const githubEnv = join(s.dir, "github-env");
      writeFileSync(githubEnv, "");
      const run = runStep(
        stepNamed(job, name),
        { needs: { build: { outputs: build } } },
        {
          workflow,
          job,
          bin: s.bin,
          cwd: s.dir,
          runnerTemp: s.runnerTemp,
          env: { GITHUB_ENV: githubEnv },
        },
      );
      return {
        skipped: /::notice::SKIPPED \(already published\)/.test(run.stdout),
        failed: readFileSync(githubEnv, "utf8") === "TS_PUBLISH_FAILED=true\n",
      };
    });
  const conflict = "npm error code E409\nnpm error Failed to save packument.";
  const published = { skipped: true, failed: false };
  const failed = { skipped: false, failed: true };
  assert.deepEqual(publish(conflict, ""), failed);
  assert.deepEqual(publish(conflict, "0.9.0\n"), failed);
  assert.deepEqual(publish(conflict, `${DEMO.version}\n`), published);
  assert.deepEqual(publish("npm error code E500", `${DEMO.version}\n`), failed);
});

test("only a release version is published as latest", () => {
  const job = publishWorkflow.jobs.build;
  const group = (version: string) => {
    const packages = JSON.stringify([{ name: "p", version }]);
    const run = runStep(
      stepNamed(job, "Group TypeScript packages by dist-tag (stable)"),
      { steps: { detect_ts: { outputs: { packages } } } },
      { workflow: publishWorkflow, job },
    );
    return run.status === 0 ? Object.keys(JSON.parse(run.stdout)) : "refused";
  };
  for (const [version, tags] of [
    ["1.2.3", ["latest"]],
    ["1.2.3+build-1", ["latest"]],
    ["1.2.3-alpha.0", ["alpha"]],
    ["1.2.3-rc1", ["rc"]],
    ["1.2.3-beta2.1", ["beta"]],
    ["1.2.3-0", "refused"],
    ["1.2.3-latest.1", "refused"],
  ] as const)
    assert.deepEqual(group(version), tags, version);
});

test("the npm publish job installs no dependencies and keeps tarballs out of the checkout", () => {
  const { build, publish } = publishWorkflow.jobs;
  assert.doesNotMatch(
    publish.steps.map((s: any) => s.run ?? "").join("\n"),
    /^[^#\n]*\b(?:pnpm|yarn|npm (?:ci|i|install))\b/m,
  );
  assert.equal(stepsUsing(publish, "pnpm/action-setup").length, 0);
  const upload = stepsUsing(build, "actions/upload-artifact").find(
    (s) => s.with.name === "npm-tarballs",
  );
  const download = stepsUsing(publish, "actions/download-artifact").find(
    (s) => s.with.name === "npm-tarballs",
  );
  assert.ok(upload && download, "missing npm-tarballs artifact");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.path, "${{ runner.temp }}/npm-tarballs/");
  assert.equal(download.with.path, "${{ runner.temp }}/npm-tarballs");
  for (const mode of ["stable", "prerelease"])
    for (const count of ["0", "1"]) {
      const { build: outputs } = PUBLISH_NPM[mode as keyof typeof PUBLISH_NPM];
      const counts = {
        ts_count: mode === "stable" ? count : "",
        pre_ts_count: mode === "prerelease" ? count : "",
      };
      const ctx = {
        needs: { build: { outputs: { ...outputs, ...counts } } },
        steps: {
          meta: { outputs: { mode } },
          detect_ts: { outputs: { count: counts.ts_count } },
          pre_ts: { outputs: { count: counts.pre_ts_count } },
        },
      };
      for (const step of [
        stepNamed(build, PACK_NPM),
        upload,
        download,
        stepNamed(publish, CHECK_NPM),
      ])
        assert.equal(
          condition(step.if, ctx),
          count === "1",
          `${step.name}: ${mode} ${count}`,
        );
    }
});
