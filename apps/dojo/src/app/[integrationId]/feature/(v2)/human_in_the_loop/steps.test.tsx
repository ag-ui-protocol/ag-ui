import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StepsFeedback } from "./steps";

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

function render(props: Record<string, unknown>) {
  const html = renderToStaticMarkup(React.createElement(StepsFeedback as React.FC<any>, props));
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
