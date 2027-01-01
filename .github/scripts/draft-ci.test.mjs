// Offline regression fixtures: execute the actual inline metadata guard and
// conditions, never a network call or a PR's build scripts. GitHub scheduling
// and token access still need validation on an authorized ready PR.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseYaml,
  condition,
  render,
  runStep,
} from "../../scripts/release/lib/workflow-model.mjs";

const load = (file) =>
  parseYaml(readFileSync(`.github/workflows/${file}`, "utf8"));
const required = load("required-checks.yml");
const independent = [
  "dojo-e2e.yml",
  "unit-claude-managed-agents-dotnet.yml",
  "unit-dart-sdk.yml",
  "unit-dotnet-sdk.yml",
  "unit-genkit-go.yml",
  "unit-go-sdk.yml",
  "unit-java-sdk.yml",
  "unit-java-spring.yml",
  "unit-kotlin-sdk.yml",
  "unit-ruby-sdk.yml",
  "unit-swift-sdk.yml",
  "rust-lint-test.yml",
  "publish-commit.yml",
];
const events = [
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
  "converted_to_draft",
  "edited",
];
const ctx = (
  event,
  draft = false,
  action = "synchronize",
  published = false,
) => ({
  github: {
    event_name: event,
    repository: "upstream/repo",
    ref: "refs/pull/42/merge",
    workflow: "unit",
    event: {
      action,
      pull_request: {
        number: 42,
        draft,
        head: { repo: { full_name: "fork/repo" } },
      },
    },
  },
  inputs: { published },
  status: "success",
});

test("every deferred workflow handles readiness, reopen, pushes, and retargeting", () => {
  for (const file of ["required-checks.yml", ...independent]) {
    assert.deepEqual(load(file).on.pull_request.types, events, file);
  }
});

for (const file of independent) {
  test(`${file}: draft/ready and non-PR allocation matrix`, () => {
    for (const [name, job] of Object.entries(load(file).jobs)) {
      for (const action of events) {
        assert.equal(
          condition(job.if, ctx("pull_request", true, action)),
          false,
          `${name}: ${action} draft`,
        );
        // converted_to_draft payloads are drafts; every other ready event runs.
        if (action !== "converted_to_draft") {
          assert.equal(
            condition(job.if, ctx("pull_request", false, action)),
            true,
            `${name}: ${action} ready`,
          );
        }
      }
      for (const event of [
        "push",
        "workflow_dispatch",
        "schedule",
        "merge_group",
        "workflow_call",
      ]) {
        assert.equal(condition(job.if, ctx(event)), true, `${name}: ${event}`);
      }
    }
  });
}

test("Dojo retains its matrix, generated-file dependency and published exceptions", () => {
  const wf = load("dojo-e2e.yml");
  assert.equal(wf.jobs.dojo.needs, "check-generated-files");
  assert.equal(wf.jobs.dojo.strategy.matrix.include.length, 38);
  assert.equal(wf.jobs.dojo.strategy["fail-fast"], false);
  assert.equal(
    wf.jobs.dojo["continue-on-error"],
    "${{ inputs.published == true }}",
  );
  for (const name of ["a2ui-config-unit", "event-trace-unit"]) {
    assert.equal(
      condition(wf.jobs[name].if, ctx("workflow_call", false, undefined, true)),
      false,
    );
  }
  assert.equal(
    condition(wf.jobs.dojo.if, ctx("workflow_call", false, undefined, true)),
    true,
  );
});

test("independent SDK PR path selection still matches their main-push coverage", () => {
  for (const file of independent.filter((f) => f !== "publish-commit.yml")) {
    const on = load(file).on;
    assert.deepEqual(
      [...on.pull_request.paths].sort(),
      [...on.push.paths].sort(),
      file,
    );
    assert.deepEqual(on.pull_request.branches, on.push.branches, file);
  }
});

test("npm previews preserve same-repository deduplication and build dependency", () => {
  const wf = load("publish-commit.yml");
  const sameRepo = ctx("pull_request");
  sameRepo.github.event.pull_request.head.repo.full_name =
    sameRepo.github.repository;
  assert.equal(condition(wf.jobs.build.if, sameRepo), false);
  assert.equal(wf.jobs.publish.needs, "build");
});

test("draft policy calls cannot cancel ready calls in a shared concurrency group", () => {
  for (const file of [
    "required-checks.yml",
    "lint-release-workflows.yml",
    "test-release-scripts.yml",
    ...independent,
  ]) {
    const group = load(file).concurrency?.group;
    if (!group) continue;
    assert.notEqual(
      render(group, ctx("pull_request", true)),
      render(group, ctx("pull_request", false)),
      file,
    );
  }
});

test("ordinary required calls defer while release-policy calls retain their selection", () => {
  for (const ready of ["true", "false", "", undefined]) {
    for (const wanted of ["true", "false", "", undefined]) {
      for (const [name, area] of Object.entries({
        lint: "lint",
        typecheck: "typecheck",
        "unit-typescript": "unit_typescript",
        "unit-python": "unit_python",
        "test-release-scripts": "release_scripts",
        "lint-release-workflows": "lint_release",
      })) {
        const policy =
          name === "test-release-scripts" || name === "lint-release-workflows";
        const needs = {
          changes: { result: "success", outputs: { ready, [area]: wanted } },
        };
        assert.equal(
          condition(required.jobs[name].if, { needs }),
          wanted === "true" && (policy || ready === "true"),
          `${name}: ${ready}/${wanted}`,
        );
        assert.equal(required.jobs[name].needs, "changes");
      }
    }
  }
});

const first = required.jobs.changes.steps.find((s) => s.id === "ready");
const final = required.jobs["required-checks"].steps.find(
  (s) => s.id === "current",
);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function fixture() {
  const event = {
    number: 42,
    draft: false,
    head: { sha: "head", ref: "feature", repo: { id: 2 } },
    base: { sha: "base", ref: "main", repo: { id: 1 } },
  };
  const run = {
    id: 10,
    display_title: "required-checks PR 42 (ready)",
    head_sha: "head",
    head_branch: "feature",
    head_repository: { id: 2 },
    pull_requests: [],
  };
  return {
    context: {
      repo: { owner: "upstream", repo: "repo" },
      runId: 10,
      sha: "merge",
      payload: { action: "synchronize", pull_request: event },
    },
    pr: { ...structuredClone(event), state: "open", merge_commit_sha: "merge" },
    data: { total_count: 1, workflow_runs: [run] },
  };
}

async function guard(f, step = first) {
  const calls = [];
  const outputs = {};
  const github = {
    rest: {
      pulls: {
        get: async (args) => {
          calls.push(args);
          if (f.error) throw f.error;
          return { data: f.pr };
        },
      },
      actions: {
        listWorkflowRuns: async (args) => {
          calls.push(args);
          return { data: f.data };
        },
      },
    },
  };
  await new AsyncFunction("github", "context", "core", step.with.script)(
    github,
    f.context,
    {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
    },
  );
  return { calls, outputs };
}

test("both metadata guards are identical, inline, read-only, and isolated from PR code", () => {
  assert.equal(first.with.script, final.with.script);
  assert.deepEqual(required.permissions, { contents: "read" });
  assert.equal(required.jobs.changes.steps[0], first);
  assert.equal(required.jobs["required-checks"].steps[0], final);
  assert.equal(
    required.jobs["required-checks"].steps.some((s) =>
      s.uses?.startsWith("actions/checkout"),
    ),
    false,
  );
  assert.doesNotMatch(
    first.with.script,
    /require\(|import\(|exec\(|spawn\(|process\.|\$\{\{/,
  );
});

test("draft open, synchronize, reopen, and return-to-draft use no metadata API calls", async () => {
  for (const action of events) {
    const f = fixture();
    f.context.payload.action = action;
    f.context.payload.pull_request.draft = true;
    assert.deepEqual(await guard(f), {
      calls: [],
      outputs: { ready: "false" },
    });
  }
});

test("opened/reopened ready, same-SHA ready, subsequent pushes and retargeted ready validate", async () => {
  for (const action of events.filter((e) => e !== "converted_to_draft")) {
    const f = fixture();
    f.context.payload.action = action;
    const result = await guard(f);
    assert.equal(result.outputs.ready, "true");
    assert.equal(result.calls.length, 2);
    assert.equal(result.calls[1].workflow_id, "required-checks.yml");
    assert.equal(result.calls[1].head_sha, "head");
    assert.equal(result.calls[1].per_page, 100);
  }
});

test("closed/draft PRs, rapid pushes, retargets and changed base/merge trees fail closed", async () => {
  for (const edit of [
    (f) => {
      f.pr.state = "closed";
    },
    (f) => {
      f.pr.draft = true;
    },
    (f) => {
      f.pr.head.sha = "new-head";
    },
    (f) => {
      f.pr.head.repo.id = 9;
    },
    (f) => {
      f.pr.base.ref = "release";
    },
    (f) => {
      f.pr.base.sha = "new-base";
    },
    (f) => {
      f.pr.base.repo.id = 9;
    },
    (f) => {
      f.pr.merge_commit_sha = "new-merge";
    },
    (f) => {
      f.pr.merge_commit_sha = null;
    },
    (f) => {
      f.error = Error("403 metadata unavailable");
    },
  ]) {
    const f = fixture();
    edit(f);
    await assert.rejects(guard(f));
    await assert.rejects(guard(f, final));
  }
});

test("older same-SHA ready or draft results cannot replace the current ready validation", async () => {
  const f = fixture();
  f.data.workflow_runs.push({ ...f.data.workflow_runs[0], id: 11 });
  f.data.total_count = 2;
  await assert.rejects(guard(f), /newer PR event/);
  f.context.runId = 11;
  f.context.payload.action = "ready_for_review";
  assert.equal((await guard(f)).outputs.ready, "true");
});

test("late draft runs do not supersede current ready validation", async () => {
  const f = fixture();
  f.data.workflow_runs.push({ ...f.data.workflow_runs[0], id: 11, display_title: "required-checks PR 42 (draft)" });
  f.data.workflow_runs.push({ ...f.data.workflow_runs[0], id: 12, display_title: "required-checks PR 43 (ready)" });
  f.data.total_count = 3;
  for (const step of [first, final]) {
    assert.equal((await guard(f, step)).outputs.ready, "true");
    f.pr.draft = true;
    await assert.rejects(guard(f, step));
    f.pr.draft = false;
  }
});

test("absent, truncated or mismatched run metadata cannot authorize a merge", async () => {
  for (const edit of [
    (f) => {
      f.data.total_count = 101;
    },
    (f) => {
      delete f.data.total_count;
    },
    (f) => {
      f.data.workflow_runs = [];
      f.data.total_count = 0;
    },
    (f) => {
      f.data.workflow_runs[0].head_sha = "other";
    },
    (f) => {
      f.data.workflow_runs[0].head_repository.id = 9;
    },
    (f) => {
      f.data.workflow_runs[0].head_branch = "other";
    },
    (f) => {
      f.data.workflow_runs[0].pull_requests = [{ number: 99 }];
    },
  ]) {
    const f = fixture();
    edit(f);
    await assert.rejects(guard(f));
  }
  const f = fixture();
  f.data.workflow_runs[0].pull_requests = [{ number: 42 }];
  assert.equal((await guard(f)).outputs.ready, "true");
});

test("the required gate fails on deferred or missing readiness even for docs-only paths", () => {
  const job = required.jobs["required-checks"];
  const step = job.steps.find(
    (s) => s.name === "Check every selected area passed",
  );
  for (const ready of ["false", "", undefined]) {
    const needs = { changes: { result: "success", outputs: { ready } } };
    const result = runStep(
      step,
      { needs, steps: { current: { outputs: { ready: "true" } } } },
      { workflow: required, job },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /Draft or stale validation/);
  }
});
