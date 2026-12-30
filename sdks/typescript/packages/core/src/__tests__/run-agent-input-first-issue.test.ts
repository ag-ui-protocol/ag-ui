import { describe, expect, it } from "vitest";
import * as z from "zod/v4";

import { MessagesSnapshotEventSchema, RunAgentInputSchema } from "../schemas";

const MANY = 1000;
const invalid = () => Array(MANY).fill(0);

const base = { threadId: "t", runId: "r", messages: [] as unknown[] };
const user = { id: "1", role: "user", content: "hi" };
const assistant = { id: "2", role: "assistant" };
const tool = { id: "3", role: "tool", toolCallId: "c1" };

function issuesOf(input: unknown) {
  const result = RunAgentInputSchema.safeParse(input);
  if (result.success) throw new Error("expected the input to be rejected");
  return result.error.issues;
}

describe("the lists of RunAgentInput stop at their first invalid item", () => {
  it.each(["messages", "tools", "context"])("%s", (field) => {
    const issues = issuesOf({ ...base, [field]: invalid() });
    expect(issues.map((issue) => issue.path)).toEqual([[field, 0]]);
  });

  it("resume", () => {
    const issues = issuesOf({ ...base, resume: invalid() });
    expect(issues.map((issue) => issue.path)).toEqual([["resume", 0]]);
  });

  it("toolCalls", () => {
    const issues = issuesOf({
      ...base,
      messages: [{ ...assistant, toolCalls: invalid() }],
    });
    expect(issues.map((issue) => issue.path)).toEqual([["messages", 0, "toolCalls", 0]]);
  });

  it.each([user, tool])("content parts of a $role message", (message) => {
    const issues = issuesOf({
      ...base,
      messages: [{ ...message, content: invalid() }],
    });
    expect(issues).toHaveLength(1);
    const [issue] = issues as z.core.$ZodIssueInvalidUnion[];
    // One entry per branch: not a string, and the first invalid part.
    expect(issue.errors.map((branch) => branch.length)).toEqual([1, 1]);
  });

  it("reports the first invalid item, with its position", () => {
    const issues = issuesOf({ ...base, messages: [user, user, 0, 0] });
    expect(issues.map((issue) => issue.path)).toEqual([["messages", 2]]);
  });

  it("parses valid lists as before, and copies them", async () => {
    const input = {
      ...base,
      messages: [
        user,
        { ...user, content: [{ type: "text", text: "a" }] },
        {
          ...assistant,
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: { name: "f", arguments: "{}" },
            },
          ],
        },
        { ...tool, content: "done" },
      ],
      tools: [{ name: "f", description: "d" }],
      context: [{ description: "d", value: "v" }],
      resume: [{ interruptId: "i", status: "resolved" }],
    };
    const parsed = RunAgentInputSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(parsed.messages).not.toBe(input.messages);
    expect(await RunAgentInputSchema.parseAsync(input)).toEqual(input);
  });

  it("still rejects a value that is not a list", () => {
    const issues = issuesOf({ ...base, messages: "no" });
    expect(issues).toMatchObject([{ code: "invalid_type", expected: "array", path: ["messages"] }]);
  });

  it("stays a zod array that schema walkers can read", () => {
    expect(RunAgentInputSchema.shape.messages).toBeInstanceOf(z.ZodArray);
    expect(RunAgentInputSchema.shape.messages.element).toBe(
      MessagesSnapshotEventSchema.shape.messages.element,
    );
  });
});
