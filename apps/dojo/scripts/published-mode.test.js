// Unit tests for the manifest rewrites in published-mode.js (no network).
// Run: node --test apps/dojo/scripts/published-mode.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmpdir } = require("node:os");
const { spawnSync } = require("node:child_process");

const {
  parseRequirement,
  rewriteUvPyproject,
  rewritePoetryPyproject,
  withMissingLanes,
  laneStatus,
  serverModules,
  npmPackagesToPublish,
  withProtocolOverrides,
  LANES,
} = require("./published-mode.js");

const producers = (entries) => new Map(entries.map(([name, latest]) => [name, { name, latest }]));

test("parseRequirement splits name, extras, spec and marker", () => {
  assert.deepEqual(parseRequirement('ag2[ag-ui,openai]>=1.0.2,<2.0.0 ; python_version >= "3.11"'), {
    name: "ag2",
    extras: "[ag-ui,openai]",
    spec: ">=1.0.2,<2.0.0",
    marker: 'python_version >= "3.11"',
  });
  assert.equal(parseRequirement("ag_ui_adk").name, "ag_ui_adk");
});

test("uv: pins the producer, floats ag-ui-protocol and drops their path sources", () => {
  const input = [
    "[project]",
    'name = "x"',
    "dependencies = [",
    '    "agno[agui,google]>=3.0.4,<4",',
    '    "ag-ui-protocol>=0.1.22,<0.2",',
    '    "fastapi>=0.116.1",',
    "]",
    "",
    "[tool.uv.sources]",
    'ag-ui-protocol = { path = "../../../../sdks/python" }',
    'other = { path = "../other" }',
    "",
  ].join("\n");
  const out = rewriteUvPyproject(input, producers([["agno", "3.1.0"]]), new Set(["ag-ui-protocol"]));
  assert.match(out, /"agno\[agui,google\]>=3\.1\.0",/);
  assert.match(out, /"ag-ui-protocol",/);
  assert.match(out, /"fastapi>=0\.116\.1",/);
  assert.doesNotMatch(out, /sdks\/python/);
  assert.match(out, /other = \{ path = "\.\.\/other" \}/);
});

test("uv: normalises names (ag_ui_adk == ag-ui-adk) and adds a missing producer", () => {
  const input = ["[project]", 'dependencies = ["ag_ui_adk", "fastapi"]', "", "[tool.uv.sources]", 'ag_ui_adk = { path = "../", editable = true }', ""].join("\n");
  const out = rewriteUvPyproject(input, producers([["ag-ui-adk", "0.7.0"], ["ag-ui-protocol", "1.0.0"]]), new Set());
  assert.match(out, /"ag_ui_adk>=0\.7\.0"/);
  assert.match(out, /"ag-ui-protocol>=1\.0\.0"/);
  assert.doesNotMatch(out, /editable/);
});

test("uv: brackets in extras do not end the dependencies array early", () => {
  const input = ["[project]", "dependencies = [", '    "pydantic-ai-slim[openai,ag-ui]>=2,<3",', '    "dotenv"', "]", ""].join("\n");
  const out = rewriteUvPyproject(input, producers([["pydantic-ai-slim", "2.52.0"]]), new Set());
  assert.match(out, /"pydantic-ai-slim\[openai,ag-ui\]>=2\.52\.0"/);
  assert.match(out, /"dotenv"\n\]/);
});

test("poetry: swaps the path dependency for the PyPI release and floats toolkit", () => {
  const input = [
    "[tool.poetry.dependencies]",
    'python = "<3.15,>=3.10"',
    'ag-ui-a2ui-toolkit = ">=0.0.4"',
    'strands-agents = {extras = ["openai"], version = "^1.35.0"}',
    'ag_ui_strands = {path = "..", develop = true}',
    "",
    "[build-system]",
    "",
  ].join("\n");
  const out = rewritePoetryPyproject(input, producers([["ag-ui-strands", "0.4.1"]]), new Set(["ag-ui-a2ui-toolkit"]));
  assert.match(out, /^ag-ui-strands = ">=0\.4\.1"$/m);
  assert.match(out, /^ag-ui-a2ui-toolkit = "\*"$/m);
  assert.match(out, /strands-agents = \{extras = \["openai"\], version = "\^1\.35\.0"\}/);
  assert.doesNotMatch(out, /develop/);
});

test("published CI lane table matches the dojo-e2e.yml matrix", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../../../.github/workflows/dojo-e2e.yml"), "utf8");
  const suites = [...workflow.matchAll(/^\s*- suite: ([\w-]+)\s*$/gm)].map((m) => m[1]);
  assert.ok(suites.length > 0);
  const publishedLanes = Object.keys(LANES).filter((lane) => LANES[lane].publishedCI !== false);
  assert.deepEqual([...suites].sort(), publishedLanes.sort());
});

test("BytePlus maps its source adapter without enrolling published CI", () => {
  const lane = "byteplus-managed-agents-typescript";
  const def = LANES[lane];
  assert.deepEqual(def.npm, ["@ag-ui/byteplus-managed-agents"]);
  assert.deepEqual(def.npmRoots, ["integrations/byteplus-managed-agents/typescript"]);
  assert.equal(def.publishedCI, false);
  assert.match(def.note, /adapter runs from source/);
  const publish = npmPackagesToPublish([lane]);
  for (const name of ["@ag-ui/core", "@ag-ui/client", "@ag-ui/byteplus-managed-agents"]) {
    assert.ok(publish.has(name), name);
  }
  assert.ok(!publish.has("@ag-ui/claude-managed-agents"));
});

test("summarize does not require a report from source-only BytePlus CI", () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "published-mode-"));
  try {
    const run = spawnSync(process.execPath, [
      path.join(__dirname, "published-mode.js"),
      "summarize", "--dir", dir, "--fail-on-failure",
    ], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /agno.*MISSING/);
    assert.doesNotMatch(run.stdout + run.stderr, /byteplus-managed-agents-typescript/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("summarize counts an expected lane with no report as failed", () => {
  const { results, failed } = withMissingLanes(
    [{ lane: "agno", outcome: "success", rows: [] }],
    ["agno", "mastra"],
  );
  assert.deepEqual(
    results.map((r) => [r.lane, r.outcome]),
    [
      ["agno", "success"],
      ["mastra", "missing"],
    ],
  );
  assert.deepEqual(failed.map((r) => r.lane), ["mastra"]);
});

test("a lane that passes on an older protocol is not counted as adoption", () => {
  const row = (pkg, resolved) => ({ package: pkg, resolved });
  const lane = (rows) => ({ lane: "pydantic-ai", outcome: "success", rows });
  assert.equal(laneStatus(lane([row("@ag-ui/client", "1.0.2"), row("ag-ui-protocol", "1.0.0")])), "adopted");
  assert.equal(laneStatus(lane([row("@ag-ui/client", "1.0.2"), row("ag-ui-protocol", "0.1.22")])), "older-protocol");
  assert.equal(laneStatus(lane([row("ag-ui-protocol", null)])), "older-protocol");
  assert.equal(laneStatus({ lane: "x", outcome: "failure", rows: [] }), "failed");

  const { failed } = withMissingLanes([lane([row("ag-ui-protocol", "0.1.22")])], ["pydantic-ai"]);
  assert.deepEqual(failed.map((r) => r.lane), ["pydantic-ai"]);
});

test("every Python lane names server modules that verify-sources can import", () => {
  const root = path.join(__dirname, "../../..");
  for (const [lane, def] of Object.entries(LANES)) {
    if (!def.python) continue;
    const modules = serverModules(root, def.python);
    assert.ok(modules.length > 0, lane);
    for (const serverModule of modules) {
      const base = path.join(root, def.python.dir, ...serverModule.split("."));
      assert.ok(
        fs.existsSync(`${base}.py`) || fs.existsSync(path.join(base, "__init__.py")),
        `${lane}: server module ${serverModule} not found in ${def.python.dir}`,
      );
    }
  }
});

test("a lane switches only its own and the protocol packages to their releases", () => {
  const publish = npmPackagesToPublish(["agno"]);
  for (const name of ["@ag-ui/core", "@ag-ui/client", "@ag-ui/agno"]) assert.ok(publish.has(name), name);
  // Another lane's package stays on repo source, so its release can't break this lane.
  assert.ok(!publish.has("@ag-ui/adk"));
  assert.ok(!publish.has("@ag-ui/mastra"));
});

test("protocol overrides update existing entries and survive a second apply", () => {
  const input = ["overrides:", "  langium: 3.2.0", '  "@ag-ui/client@0.0.59": 1.0.1', "  zod: 3.25.76", ""].join("\n");
  const versions = new Map([["@ag-ui/client", "1.0.2"]]);
  const once = withProtocolOverrides(input, versions).text;
  assert.match(once, /^  "@ag-ui\/client": 1\.0\.2$/m);
  assert.match(once, /^  "@ag-ui\/client@0\.0\.59": 1\.0\.2$/m);
  // A second apply (e.g. after a failed install) must not add the key again.
  assert.equal(withProtocolOverrides(once, versions).text, once);
});

test("a standalone example's workspace file gets an overrides block", () => {
  const input = "packages:\n  - '.'";
  const versions = new Map([
    ["@ag-ui/core", "1.0.2"],
    ["@ag-ui/client", "1.0.2"],
  ]);
  const once = withProtocolOverrides(input, versions, { createBlock: true }).text;
  assert.equal(once, "packages:\n  - '.'\noverrides:\n  \"@ag-ui/client\": 1.0.2\n  \"@ag-ui/core\": 1.0.2\n");
  assert.equal(withProtocolOverrides(once, versions, { createBlock: true }).text, once);
  // The root workspace must already have the block.
  assert.throws(() => withProtocolOverrides(input, versions), /no overrides block/);
});
