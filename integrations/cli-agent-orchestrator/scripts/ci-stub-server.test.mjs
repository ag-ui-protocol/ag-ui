import assert from "node:assert/strict";
import test from "node:test";
import { runEvents } from "./ci-stub-server.mjs";

const valid = (approved) => ({
  interruptId: "cao-stub-interrupt-1",
  status: "resolved",
  payload: { approved },
});

for (const resume of [[null], [0], [false], [""], [valid(true), null]])
  test(`resume ${JSON.stringify(resume)} is rejected with RUN_ERROR`, () => {
    const events = runEvents({ resume });
    assert.equal(events.at(-1).type, "RUN_ERROR");
    assert.equal(events.at(-1).code, "invalid_resume");
  });

test("valid approve and reject entries keep their behaviour", () => {
  for (const [approved, text] of [
    [true, "Approved: the agent continues."],
    [false, "Rejected: the agent was denied."],
  ]) {
    const events = runEvents({ resume: [valid(approved)] });
    assert.equal(events.at(-1).type, "RUN_FINISHED");
    assert.ok(events.some((e) => e.delta === text));
  }
});
