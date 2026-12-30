/**
 * Tests for the resume-skips-regeneration fix.
 *
 * On a second interrupt-resume cycle, the LangGraph thread state holds the
 * tool and AI messages from the first interrupt while the frontend's
 * input.messages does not, so the checkpoint has more messages than the
 * request. Without a resume check, prepareStream would read that as a
 * regeneration and restart the graph, and the second interrupt would never
 * reach the frontend. A resume is not a regeneration, so prepareStream skips
 * regeneration detection when the request carries one: a non-empty
 * RunAgentInput.resume[] or a non-null forwardedProps.command.resume.
 *
 * These tests check only that resume rule. `shouldRegenerate` below asks the
 * same helpers prepareStream asks (`aguiResumeEntries`, `legacyCommandResume`)
 * whether there is a resume, then applies prepareStream's message-count check.
 * It leaves out the continuation checks prepareStream also runs (whether the
 * request's message IDs are already in the checkpoint, and its last user
 * message), so it is not a full copy of the regeneration decision.
 */

import { describe, it, expect } from "vitest";
import { aguiResumeEntries, legacyCommandResume } from "./interrupts";

interface LangGraphPlatformMessage {
  id: string;
  type: string;
  content?: string;
}

interface AgUiMessage {
  id: string;
  role: string;
  content?: string;
}

/**
 * The resume part of prepareStream's regeneration check, with its
 * message-count comparison and without its continuation checks. Returns true
 * when a request without a resume would be considered for regeneration.
 */
function shouldRegenerate(params: {
  agentStateMessages: LangGraphPlatformMessage[];
  inputMessages: AgUiMessage[];
  commandResume: unknown;
  aguiResume?: unknown[];
}): boolean {
  const { agentStateMessages, inputMessages, commandResume, aguiResume } = params;

  const stateNonSystemCount = agentStateMessages.filter(
    (m) => m.type !== "system",
  ).length;
  const inputNonSystemCount = inputMessages.filter(
    (m) => m.role !== "system",
  ).length;

  // The same resume helpers prepareStream uses.
  const hasResume =
    aguiResumeEntries(aguiResume as any) !== undefined ||
    legacyCommandResume({ command: { resume: commandResume } }) !== undefined;
  return !hasResume && stateNonSystemCount > inputNonSystemCount;
}

describe("Resume skips regeneration detection", () => {
  // Simulate 2nd interrupt-resume: thread state has 5 messages (user + ai + tool_call
  // + tool_result + ai), frontend only sent 2 (user + ai from first round).
  const threadStateMessages: LangGraphPlatformMessage[] = [
    { id: "1", type: "human", content: "Schedule a meeting" },
    { id: "2", type: "ai", content: "Sure, let me check calendars" },
    { id: "3", type: "tool", content: '{"available": ["3pm","4pm"]}' },
    { id: "4", type: "ai", content: "Pick a time" },
    { id: "5", type: "human", content: "3pm please" },
  ];

  const frontendMessages: AgUiMessage[] = [
    { id: "1", role: "user", content: "Schedule a meeting" },
    { id: "5", role: "user", content: "3pm please" },
  ];

  it("should NOT regenerate when command.resume is set (the bug fix)", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: { action: "pick_time", value: "3pm" },
      }),
    ).toBe(false);
  });

  it("should NOT regenerate when command.resume is a string", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: '{"action":"pick_time","value":"3pm"}',
      }),
    ).toBe(false);
  });

  it("SHOULD regenerate when command.resume is NOT set and state has more messages", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: undefined,
      }),
    ).toBe(true);
  });

  it("SHOULD regenerate when command.resume is null and state has more messages", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: null,
      }),
    ).toBe(true);
  });

  it("should NOT regenerate when message counts are equal (regardless of resume)", () => {
    const equalMessages: LangGraphPlatformMessage[] = [
      { id: "1", type: "human", content: "Hello" },
    ];
    const equalInput: AgUiMessage[] = [
      { id: "1", role: "user", content: "Hello" },
    ];

    expect(
      shouldRegenerate({
        agentStateMessages: equalMessages,
        inputMessages: equalInput,
        commandResume: undefined,
      }),
    ).toBe(false);
  });

  it("should NOT regenerate when input has MORE messages than state", () => {
    const smallState: LangGraphPlatformMessage[] = [
      { id: "1", type: "human", content: "Hello" },
    ];
    const bigInput: AgUiMessage[] = [
      { id: "1", role: "user", content: "Hello" },
      { id: "2", role: "assistant", content: "Hi there" },
      { id: "3", role: "user", content: "How are you?" },
    ];

    expect(
      shouldRegenerate({
        agentStateMessages: smallState,
        inputMessages: bigInput,
        commandResume: undefined,
      }),
    ).toBe(false);
  });

  it("should filter system messages from both sides", () => {
    // 3 state messages but 1 is system → 2 non-system
    const stateWithSystem: LangGraphPlatformMessage[] = [
      { id: "sys", type: "system", content: "Context injection" },
      { id: "1", type: "human", content: "Hello" },
      { id: "2", type: "ai", content: "Hi" },
    ];
    // 2 input messages but 1 is system → 1 non-system
    // stateNonSystemCount (2) > inputNonSystemCount (1) → would regenerate
    const inputWithSystem: AgUiMessage[] = [
      { id: "sys", role: "system", content: "System prompt" },
      { id: "1", role: "user", content: "Hello" },
    ];

    // Without resume: regenerates
    expect(
      shouldRegenerate({
        agentStateMessages: stateWithSystem,
        inputMessages: inputWithSystem,
        commandResume: undefined,
      }),
    ).toBe(true);

    // With resume: skips regeneration
    expect(
      shouldRegenerate({
        agentStateMessages: stateWithSystem,
        inputMessages: inputWithSystem,
        commandResume: "some_value",
      }),
    ).toBe(false);
  });

  it("treats an empty resume object as a resume (command.resume = {})", () => {
    // Only null and undefined are no resume, so a client sending resume: {} is resuming
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: {},
      }),
    ).toBe(false);
  });

  it("treats resume = false as a resume (only null and undefined are no resume)", () => {
    // A falsy but non-null resume is still an answer to the interrupt.
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: false,
      }),
    ).toBe(false);
  });

  it("treats resume = 0 as a resume (only null and undefined are no resume)", () => {
    // A falsy but non-null resume is still an answer to the interrupt.
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: 0,
      }),
    ).toBe(false);
  });
});

describe("Resume skips regeneration detection — input.resume path", () => {
  const threadStateMessages: LangGraphPlatformMessage[] = [
    { id: "1", type: "human", content: "Schedule a meeting" },
    { id: "2", type: "ai", content: "Sure, let me check calendars" },
    { id: "3", type: "tool", content: '{"available": ["3pm","4pm"]}' },
    { id: "4", type: "ai", content: "Pick a time" },
    { id: "5", type: "human", content: "3pm please" },
  ];

  const frontendMessages: AgUiMessage[] = [
    { id: "1", role: "user", content: "Schedule a meeting" },
    { id: "5", role: "user", content: "3pm please" },
  ];

  it("should NOT regenerate when input.resume is set (AG-UI standard)", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: undefined,
        aguiResume: [{ interruptId: "i1", status: "resolved", payload: { approved: true } }],
      }),
    ).toBe(false);
  });

  it("should NOT regenerate when both input.resume and command.resume are set", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: "legacy_value",
        aguiResume: [{ interruptId: "i1", status: "resolved", payload: true }],
      }),
    ).toBe(false);
  });

  it("SHOULD regenerate when input.resume is empty array (treated as absent)", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: undefined,
        aguiResume: [],
      }),
    ).toBe(true);
  });

  it("SHOULD regenerate when input.resume is undefined and command.resume is not set", () => {
    expect(
      shouldRegenerate({
        agentStateMessages: threadStateMessages,
        inputMessages: frontendMessages,
        commandResume: undefined,
        aguiResume: undefined,
      }),
    ).toBe(true);
  });
});
