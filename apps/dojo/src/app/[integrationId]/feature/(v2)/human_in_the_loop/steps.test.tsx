import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StepsFeedback, type StepsFeedbackProps } from "./steps";

// A completed approval, as the Dojo renders it when the card mounts fresh (a reload, or a
// client returning to the thread): the tool call's arguments, status "complete", and the
// tool result the person's decision produced. Nothing from the live session survives.
const proposed = {
  steps: [
    { description: "Start The Planning", status: "enabled" as const },
    { description: "Design spacecraft", status: "enabled" as const },
    { description: "Launch mission", status: "enabled" as const },
  ],
};
const acceptedTwo = JSON.stringify({
  accepted: true,
  steps: [
    { description: "Design spacecraft", status: "enabled" },
    { description: "Launch mission", status: "enabled" },
  ],
});

function render(props: StepsFeedbackProps) {
  const html = renderToStaticMarkup(React.createElement(StepsFeedback, props));
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const checked = [...html.matchAll(/<input[^>]*>/g)].map((m) => /\schecked(=""|\s|>|\/)/.test(m[0]));
  return { text, checked };
}

test("a completed approval mounted fresh shows the decision that was made", () => {
  const { text, checked } = render({ args: proposed, status: "complete", result: acceptedTwo });
  assert.match(text, /2\/3 Selected/);
  assert.deepEqual(checked, [false, true, true]);
  assert.match(text, /Accepted/);
  assert.doesNotMatch(text, /Confirm/);
});

test("a completed rejection mounted fresh shows Rejected", () => {
  const { text } = render({ args: proposed, status: "complete", result: JSON.stringify({ accepted: false }) });
  assert.match(text, /Rejected/);
  assert.doesNotMatch(text, /Confirm/);
});

// Control: without the tool result there is no decision to show, and the card must not
// guess one. The current card passes this; a fix that defaults to Accepted would not.
test("control: with only the proposal in history, the card does not claim a decision", () => {
  const { text } = render({ args: proposed, status: "complete", result: undefined });
  assert.doesNotMatch(text, /Accepted|Rejected/);
});

// The result lists the confirmed steps by description, in order, with no row index. When
// descriptions repeat, the order sometimes places them and sometimes doesn't.
const step = (description: string) => ({ description, status: "enabled" as const });
const acceptedSteps = (...descriptions: string[]) => JSON.stringify({ accepted: true, steps: descriptions.map(step) });

test("repeated descriptions: the order of the confirmed steps places them", () => {
  const args = { steps: [step("Review"), step("Deploy"), step("Review")] };
  const { text, checked } = render({ args, status: "complete", result: acceptedSteps("Deploy", "Review") });
  assert.match(text, /2\/3 Selected/);
  assert.deepEqual(checked, [false, true, true]);
});

test("repeated descriptions the record can't place: the card says so instead of picking a row", () => {
  const args = { steps: [step("Review"), step("Review")] };
  const { text, checked } = render({ args, status: "complete", result: acceptedSteps("Review") });
  assert.match(text, /1\/2 Selected/);
  assert.deepEqual(checked, [false, false]);
  assert.match(text, /1 of steps 1 and 2 \(“Review”\) was approved; the record doesn’t say which\./);
  assert.match(text, /Accepted/);
});

test("a malformed or foreign result is not restored", () => {
  for (const result of [
    JSON.stringify({ accepted: true, steps: {} }),
    JSON.stringify({ accepted: true, steps: [null] }),
    JSON.stringify({ accepted: true }),
    acceptedSteps("Not one of these steps"),
  ]) {
    const { text } = render({ args: proposed, status: "complete", result });
    assert.doesNotMatch(text, /Accepted|Rejected/, result);
  }
});
