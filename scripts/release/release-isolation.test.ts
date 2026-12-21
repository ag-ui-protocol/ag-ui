// Pins what the release, preview and e2e workflows keep apart: caches, build
// code, publishing identities and data from other runs.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseYaml } from "./lib/workflow-model.mjs";

const load = (file: string) =>
  parseYaml(readFileSync(join(".github/workflows", file), "utf8"));
const publishWorkflow = load("publish-release.yml");
const prepareWorkflow = load("prepare-release.yml");

const stepsUsing = (job: any, action: string): any[] =>
  job.steps.filter((s: any) => String(s.uses ?? "").startsWith(`${action}@`));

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
