// Offline fixtures for native admission keys and the actual read-only guards.
// Native cancellation orders admission, not event creation. These fixtures do
// not claim atomic latest-event ordering or live GitHub cancellation evidence.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseYaml,
  render,
  condition,
} from "../../scripts/release/lib/workflow-model.mjs";

const load = (file) =>
  parseYaml(readFileSync(`.github/workflows/${file}`, "utf8"));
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
];
const required = [
  "required-checks.yml",
  "lint-typescript.yml",
  "typecheck-typescript.yml",
  "lint-release-workflows.yml",
  "test-release-scripts.yml",
];
const context = (
  id = 1,
  attempt = 1,
  event = "pull_request",
  draft = false,
  number = 42,
) => ({
  github: {
    repository: "o/r",
    workflow: "unit",
    ref:
      event === "pull_request"
        ? `refs/pull/${number}/merge`
        : "refs/heads/main",
    event_name: event,
    run_id: id,
    run_attempt: attempt,
    event: {
      action: "synchronize",
      pull_request: { number, draft, head: { sha: `head-${id}` } },
    },
  },
});
const group = (file, ctx) => render(load(file).concurrency.group, ctx);
const cancel = (file, ctx) =>
  render(load(file).concurrency["cancel-in-progress"], ctx) === "true";

for (const file of [...independent, ...required]) {
  test(`${file}: ordinary ready pushes supersede across SHAs; reruns cannot cancel current or pending ordinary work`, () => {
    assert.equal(group(file, context(1)), group(file, context(2)));
    assert.equal(cancel(file, context(2)), true);
    assert.notEqual(group(file, context(1, 2)), group(file, context(2)));
    assert.notEqual(group(file, context(1, 2)), group(file, context(1, 3)));
    assert.notEqual(group(file, context(1, 2)), group(file, context(2, 2)));
  });
}

test("independent workflow keys isolate PRs, workflows, draft/ready and non-PR events", () => {
  const keys = independent.map((f) => group(f, context()));
  assert.equal(new Set(keys).size, independent.length);
  for (const file of independent) {
    assert.notEqual(
      group(file, context()),
      group(file, context(2, 1, "pull_request", false, 43)),
      file,
    );
    assert.notEqual(
      group(file, context()),
      group(file, context(2, 1, "pull_request", true)),
      file,
    );
    assert.notEqual(
      group(file, context()),
      group(file, context(2, 1, "push")),
      file,
    );
  }
});

test("new cancellation groups leave main, published, manual and merge-group runs independent", () => {
  const added = [
    "dojo-e2e.yml",
    "unit-dart-sdk.yml",
    "unit-genkit-go.yml",
    "unit-go-sdk.yml",
    "unit-kotlin-sdk.yml",
    "unit-ruby-sdk.yml",
    "rust-lint-test.yml",
  ];
  for (const file of added) {
    for (const event of [
      "push",
      "schedule",
      "workflow_dispatch",
      "workflow_call",
      "merge_group",
    ]) {
      assert.equal(
        cancel(file, context(2, 1, event)),
        false,
        `${file}: ${event}`,
      );
      assert.notEqual(
        group(file, context(1, 1, event)),
        group(file, context(2, 1, event)),
      );
      assert.notEqual(
        group(file, context(1, 1, event)),
        group(file, context(1, 2, event)),
      );
    }
  }
});

test("existing non-PR concurrency groups and cancellation stay unchanged", () => {
  const expected = {
    "unit-dotnet-sdk.yml": "unit-refs/heads/main-non-pr",
    "unit-swift-sdk.yml": "unit-refs/heads/main-non-pr",
    "unit-java-sdk.yml": "unit-java-refs/heads/main-non-pr",
    "unit-java-spring.yml": "unit-java-spring-refs/heads/main-non-pr",
    "unit-claude-managed-agents-dotnet.yml":
      "unit-claude-managed-agents-dotnet-refs/heads/main-non-pr",
    "lint-typescript.yml": "o/r-lint-typescript-refs/heads/main",
    "typecheck-typescript.yml": "o/r-typecheck-typescript-refs/heads/main",
    "lint-release-workflows.yml":
      "o/r-lint-release-workflows-refs/heads/main-non-pr",
    "test-release-scripts.yml":
      "o/r-test-release-scripts-refs/heads/main-non-pr",
  };
  for (const [file, wanted] of Object.entries(expected)) {
    for (const attempt of [1, 2]) {
      assert.equal(group(file, context(1, attempt, "push")), wanted);
      assert.equal(cancel(file, context(1, attempt, "push")), true);
    }
  }
});

test("matrix siblings share one workflow cancellation boundary without canceling each other", () => {
  for (const file of independent) {
    const wf = load(file);
    for (const job of Object.values(wf.jobs))
      assert.equal(job.concurrency, undefined, file);
  }
  const dojo = load("dojo-e2e.yml");
  assert.equal(dojo.jobs.dojo.strategy.matrix.include.length, 38);
  assert.equal(dojo.jobs.dojo.strategy["fail-fast"], false);
  assert.equal(dojo.jobs.dojo.needs, "check-generated-files");
  assert.equal(
    load("rust-lint-test.yml").jobs.rust.strategy.matrix.os.length,
    3,
  );
  assert.equal(
    load("unit-dart-sdk.yml").jobs.consumer.strategy.matrix.sdk.length,
    2,
  );
});

const guardName = "Reject an obsolete PR checkout";
const guards = independent.flatMap((file) =>
  Object.entries(load(file).jobs).flatMap(([id, job]) => {
    // Dojo's matrix is already downstream of the generated-file guard.
    if (file === "dojo-e2e.yml" && id === "dojo") return [];
    assert.equal(
      job.steps[0].name,
      guardName,
      `${file}/${id}: guard before checkout/setup`,
    );
    assert.equal(condition(job.steps[0].if, context()), true);
    assert.equal(condition(job.steps[0].if, context(1, 1, "push")), false);
    return [{ file, id, step: job.steps[0] }];
  }),
);
const script = guards[0].step.with.script;

test("all early guards use the same pinned inline metadata read without a new job or authority", () => {
  for (const { file, step } of guards) {
    assert.equal(step.with.script, script, file);
    assert.equal(
      step.uses,
      "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3",
    );
    assert.doesNotMatch(
      script,
      /require\(|import\(|process\.|exec\(|spawn\(|\$\{\{/,
    );
    assert.equal(load(file).permissions?.actions, undefined);
    assert.equal(load(file).on.pull_request_target, undefined);
  }
});

function fixture() {
  const pr = {
    number: 42,
    state: "open",
    draft: false,
    merge_commit_sha: "merge",
    head: { sha: "head", repo: { id: 2 } },
    base: { ref: "main", sha: "base", repo: { id: 1 } },
  };
  return {
    pr,
    context: {
      repo: { owner: "o", repo: "r" },
      sha: "merge",
      payload: { pull_request: structuredClone(pr) },
    },
  };
}
async function runGuard(f) {
  let calls = 0;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction("github", "context", script)(
    {
      rest: {
        pulls: {
          get: async (args) => {
            calls++;
            assert.deepEqual(args, { owner: "o", repo: "r", pull_number: 42 });
            if (f.error) throw f.error;
            return { data: f.pr };
          },
        },
      },
    },
    f.context,
  );
  return calls;
}

test("current ready validation, including same-SHA ready transitions, continues after one read", async () => {
  assert.equal(await runGuard(fixture()), 1);
});
test("obsolete reruns, force pushes, retargets and return-to-draft stop before heavy setup", async () => {
  for (const edit of [
    (f) => {
      f.pr.head.sha = "next";
    },
    (f) => {
      f.pr.head.repo.id = 9;
    },
    (f) => {
      f.pr.base.ref = "release";
    },
    (f) => {
      f.pr.base.sha = "next-base";
    },
    (f) => {
      f.pr.base.repo.id = 9;
    },
    (f) => {
      f.pr.merge_commit_sha = "next-merge";
    },
    (f) => {
      f.pr.draft = true;
    },
    (f) => {
      f.pr.state = "closed";
    },
    (f) => {
      f.pr.merge_commit_sha = null;
    },
    (f) => {
      f.error = Error("metadata unavailable");
    },
  ]) {
    const f = fixture();
    edit(f);
    await assert.rejects(runGuard(f));
  }
});

test("limits: a path-filtered-away revision cannot cancel prior work", () => {
  for (const file of independent)
    assert.ok(load(file).on.pull_request.paths.length > 0, file);
});
test("limits: delayed first attempts may still cancel newer optional work before the guard runs", () => {
  // Native grouping uses event context, not a live PR read. The guard prevents
  // obsolete setup/success but cannot undo native admission's cancellation.
  assert.equal(
    group("dojo-e2e.yml", context(1)),
    group("dojo-e2e.yml", context(2)),
  );
  assert.equal(cancel("dojo-e2e.yml", context(1)), true);
});
test("required aggregate keeps all dependencies and rejects cancellation instead of accepting missing validation", () => {
  const wf = load("required-checks.yml");
  assert.deepEqual(wf.jobs["required-checks"].needs, [
    "changes",
    "lint",
    "typecheck",
    "unit-typescript",
    "unit-python",
    "test-release-scripts",
    "lint-release-workflows",
  ]);
  assert.equal(wf.jobs["required-checks"].if, "${{ always() }}");
  assert.match(
    wf.jobs["required-checks"].steps[0].with.script,
    /runs.some\(run => run.id > context.runId\)/,
  );
});

test("fork preview protects ready work from late drafts, old reruns and other PRs", () => {
  const file = "publish-commit.yml";
  const current = context(10);
  assert.equal(group(file, current), group(file, context(9)));
  assert.equal(cancel(file, current), true);
  for (const competing of [
    context(11, 1, "pull_request", true),
    context(9, 2),
    context(11, 1, "pull_request", false, 43),
    context(11, 1, "push"),
  ]) {
    assert.notEqual(group(file, current), group(file, competing));
  }
  assert.equal(group(file, context(11, 2, "push")), group(file, context(12, 1, "push")));
  assert.equal(load(file).permissions.contents, "read");
  assert.equal(load(file).permissions.actions, undefined);
});

test("Dojo selects runner changes on pushes and same-head ready events", () => {
  const events = load("dojo-e2e.yml").on;
  for (const trigger of [events.push, events.pull_request]) {
    assert.ok(trigger.paths.includes("scripts/local-browser/**"));
    assert.ok(trigger.paths.includes("apps/dojo/**"));
  }
  assert.ok(events.pull_request.types.includes("ready_for_review"));
});

test("Dart CI keeps its browser coverage behind the SDK launcher on Linux", () => {
  const workflow = load("unit-dart-sdk.yml");
  assert.equal(workflow.jobs.dart["runs-on"], "ubuntu-latest");
  assert.equal(workflow.jobs.dart.steps.find(step => step.name === "Run bounded SSE browser tests").run, "node tool/test-chrome.mjs");
  for (const trigger of [workflow.on.push, workflow.on.pull_request]) {
    assert.ok(trigger.paths.includes("scripts/local-browser/policy.mjs"));
  }
});
