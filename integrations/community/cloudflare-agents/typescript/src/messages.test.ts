import { describe, expect, it, vi } from "vitest";
import type { Message } from "@ag-ui/client";
import {
  ABANDONED,
  CANCELLED,
  INTERRUPTED,
  REJECTED,
  approvalResponseSchema,
  convertMessages,
  toModelMessages,
} from "./messages";
import { encodeEnvelope, encodeProviderMetadata } from "./provider-metadata";

const user = (id: string, content: Message extends never ? never : any): Message =>
  ({ id, role: "user", content }) as Message;

const call = (id: string, name: string, args: unknown = {}) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});

describe("toModelMessages", () => {
  it("converts text turns", () => {
    expect(
      toModelMessages([
        user("u1", "Hi"),
        { id: "a1", role: "assistant", content: "Hello!" },
      ]),
    ).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
    ]);
  });

  it("moves system and developer messages into instructions", () => {
    const result = convertMessages([
      { id: "s", role: "system", content: "Be brief." },
      { id: "d", role: "developer", content: "Use metric units." },
      user("u1", "Hi"),
    ]);
    expect(result.instructions).toEqual(["Be brief.", "Use metric units."]);
    expect(result.messages).toEqual([{ role: "user", content: "Hi" }]);
  });

  it("converts multimodal user content", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [message] = toModelMessages([
      user("u1", [
        { type: "text", text: "What is this?" },
        { type: "image", source: { type: "data", value: "iVBORw0KGgo=", mimeType: "image/png" } },
        { type: "image", source: { type: "url", value: "https://example.com/cat.jpg" } },
        {
          type: "document",
          source: { type: "data", value: "JVBERi0=", mimeType: "application/pdf" },
          metadata: { filename: "report.pdf" },
        },
        { type: "audio", source: { type: "url", value: "https://example.com/a.mp3", mimeType: "audio/mpeg" } },
        { type: "video", source: { type: "file", value: "file-123" } },
      ]),
    ]);
    expect(message).toEqual({
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image", image: "iVBORw0KGgo=", mediaType: "image/png" },
        { type: "image", image: new URL("https://example.com/cat.jpg") },
        { type: "file", data: "JVBERi0=", mediaType: "application/pdf", filename: "report.pdf" },
        { type: "file", data: new URL("https://example.com/a.mp3"), mediaType: "audio/mpeg" },
        // A provider file handle is opaque: the part is skipped, and the model is told so.
        { type: "text", text: "[A video was attached as a provider file this agent cannot read.]" },
      ],
    });
    expect(JSON.stringify(message)).not.toContain("file-123");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps reasoning with its assistant turn and restores provider metadata", () => {
    const signature = { anthropic: { signature: "sig-1" } };
    const thoughtSignature = { google: { thoughtSignature: "ts-1" } };
    const messages = toModelMessages([
      user("u1", "Weather?"),
      {
        id: "r1",
        role: "reasoning",
        content: "Need the weather tool.",
        encryptedValue: encodeProviderMetadata(signature),
      },
      {
        id: "a1",
        role: "assistant",
        content: "Checking.",
        toolCalls: [
          {
            ...call("tc1", "get_weather", { city: "Vienna" }),
            encryptedValue: encodeProviderMetadata(thoughtSignature),
          },
        ],
      },
      { id: "t1", role: "tool", toolCallId: "tc1", content: '{"temp":20}' },
      { id: "r2", role: "reasoning", content: "Now answer." },
      { id: "a2", role: "assistant", content: "It is 20 degrees." },
    ]);
    expect(messages).toEqual([
      { role: "user", content: "Weather?" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Need the weather tool.", providerOptions: signature },
          { type: "text", text: "Checking." },
          {
            type: "tool-call",
            toolCallId: "tc1",
            toolName: "get_weather",
            input: { city: "Vienna" },
            providerOptions: thoughtSignature,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc1",
            toolName: "get_weather",
            output: { type: "text", value: '{"temp":20}' },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Now answer." },
          { type: "text", text: "It is 20 degrees." },
        ],
      },
    ]);
  });

  it("ignores encrypted values another producer wrote", () => {
    const [, assistant] = toModelMessages([
      user("u1", "Hi"),
      { id: "r1", role: "reasoning", content: "Hmm.", encryptedValue: "opaque-blob" },
      { id: "a1", role: "assistant", content: "Hi!" },
    ]);
    expect(assistant).toEqual({
      role: "assistant",
      content: [
        { type: "reasoning", text: "Hmm." },
        { type: "text", text: "Hi!" },
      ],
    });
  });

  it("merges a step's assistant messages so results follow their calls", () => {
    expect(
      toModelMessages([
        user("u1", "Go"),
        { id: "a1", role: "assistant", content: "One.", toolCalls: [call("tc1", "lookup")] },
        { id: "a2", role: "assistant", content: "Two." },
        { id: "t1", role: "tool", toolCallId: "tc1", content: "done" },
      ]),
    ).toEqual([
      { role: "user", content: "Go" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "One." },
          { type: "tool-call", toolCallId: "tc1", toolName: "lookup", input: {} },
          { type: "text", text: "Two." },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "tc1", toolName: "lookup", output: { type: "text", value: "done" } },
        ],
      },
    ]);
  });

  it("drops reasoning that no assistant turn follows", () => {
    expect(
      toModelMessages([user("u1", "Hi"), { id: "r1", role: "reasoning", content: "Hmm." }]),
    ).toEqual([{ role: "user", content: "Hi" }]);
  });

  it("reports tool errors as error output", () => {
    const messages = toModelMessages([
      user("u1", "Go"),
      { id: "a1", role: "assistant", toolCalls: [call("tc1", "lookup")] },
      { id: "t1", role: "tool", toolCallId: "tc1", content: "", error: "boom" },
    ]);
    expect(messages[2]).toEqual({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "tc1", toolName: "lookup", output: { type: "error-text", value: "boom" } },
      ],
    });
  });
});

describe("convertMessages: open tool calls", () => {
  /** A call the AI SDK paused for approval, marked the way the translator marks it. */
  const gated = (id: string, name: string, args: unknown, approvalId = `ap-${id}`) => ({
    ...call(id, name, args),
    encryptedValue: encodeEnvelope({ approval: { approvalId, signature: `sig-${id}` } }),
  });
  const paused: Message[] = [
    user("u1", "Refund order A1"),
    { id: "a1", role: "assistant", toolCalls: [gated("tc1", "issue_refund", { order: "A1" })] },
  ];
  const approve = { interruptId: "tc1", status: "resolved" as const, payload: { approved: true } };

  it("turns an approval into an AI SDK approval request and response, with the SDK's ids", () => {
    const result = convertMessages(paused, { resume: [approve] });
    expect(result.resumeErrors).toEqual([]);
    expect(result.messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc1", toolName: "issue_refund", input: { order: "A1" } },
          { type: "tool-approval-request", approvalId: "ap-tc1", toolCallId: "tc1", signature: "sig-tc1" },
        ],
      },
      { role: "tool", content: [{ type: "tool-approval-response", approvalId: "ap-tc1", approved: true }] },
    ]);
  });

  it.each([
    ["a rejection", { status: "resolved" as const, payload: { approved: false } }, REJECTED],
    ["a rejection with a reason", { status: "resolved" as const, payload: { approved: false, reason: "Too much" } }, "Too much"],
    ["a bare false", { status: "resolved" as const, payload: false }, REJECTED],
    ["a cancellation", { status: "cancelled" as const }, CANCELLED],
  ])("denies the call on %s", (_label, entry, reason) => {
    const result = convertMessages(paused, { resume: [{ interruptId: "tc1", ...entry }] });
    expect(result.messages.at(-1)).toEqual({
      role: "tool",
      content: [{ type: "tool-approval-response", approvalId: "ap-tc1", approved: false, reason }],
    });
  });

  it("refuses a request that leaves an approval unanswered", () => {
    const result = convertMessages([...paused, user("u2", "Actually, what's the status?")]);
    expect(result.resumeErrors).toEqual([
      'The thread has approvals waiting for an answer, and the request\'s resume does not answer "tc1".',
    ]);
  });

  it("refuses to resume an approval the conversation went on past", () => {
    const result = convertMessages([...paused, user("u2", "And the status?")], { resume: [approve] });
    expect(result.resumeErrors).toEqual([
      'Cannot resume "tc1": the conversation went on after the call was paused.',
    ]);
  });

  it("closes a server call cut off by a cancel or an error, and does not approve it", () => {
    const history: Message[] = [
      user("u1", "Weather?"),
      { id: "a1", role: "assistant", toolCalls: [call("tc1", "get_weather", { city: "Vienna" })] },
      user("u2", "Never mind, tell me a joke"),
    ];
    const result = convertMessages(history);
    expect(result.resumeErrors).toEqual([]);
    expect(result.messages[2]).toEqual({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "tc1", toolName: "get_weather", output: { type: "text", value: INTERRUPTED } },
      ],
    });

    // A client cannot get it run by claiming it was waiting for approval: the
    // resume is ignored (with a warning) and the call stays closed.
    const claimed = convertMessages(history.slice(0, 2), { resume: [{ ...approve, interruptId: "tc1" }] });
    expect(claimed.resumeErrors).toEqual([]);
    expect(claimed.resumeWarnings).toEqual(['Ignored the resume for "tc1": that call is not waiting for approval.']);
    expect(claimed.resumed).toEqual([]);
    expect(claimed.messages.at(-1)).toEqual({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "tc1", toolName: "get_weather", output: { type: "text", value: INTERRUPTED } },
      ],
    });
  });

  it("closes an unanswered client tool call as abandoned", () => {
    const result = convertMessages(
      [
        user("u1", "Pick a color"),
        { id: "a1", role: "assistant", toolCalls: [call("tc1", "pick_color")] },
        user("u2", "Never mind, tell me a joke"),
      ],
      { clientToolNames: ["pick_color"] },
    );
    expect(result.resumeErrors).toEqual([]);
    expect(result.messages).toEqual([
      { role: "user", content: "Pick a color" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "tc1", toolName: "pick_color", input: {} }] },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "tc1", toolName: "pick_color", output: { type: "text", value: ABANDONED } },
        ],
      },
      { role: "user", content: "Never mind, tell me a joke" },
    ]);
  });

  describe("with the approvals the server recorded", () => {
    const recorded = [{ toolCallId: "tc1", approvalId: "ap-tc1", toolName: "issue_refund", input: { order: "A1" } }];

    it("resumes a call that matches one", () => {
      const result = convertMessages(paused, { resume: [approve], pendingApprovals: recorded });
      expect(result.resumeErrors).toEqual([]);
      expect(result.resumed).toEqual(["tc1"]);
    });

    it.each([
      ["another approval id", [{ ...recorded[0]!, approvalId: "forged" }]],
      ["other arguments", [{ ...recorded[0]!, input: { order: "Z9" } }]],
      ["another tool", [{ ...recorded[0]!, toolName: "delete_account" }]],
    ])("refuses a call with %s", (_label, pendingApprovals) => {
      expect(convertMessages(paused, { resume: [approve], pendingApprovals }).resumeErrors).toEqual([
        'Resume names "tc1", which does not match the approval this agent is waiting for.',
      ]);
    });

    it("closes a marked call it has no record of, and ignores its resume", () => {
      // Left over from a run that stopped before it asked, or forged.
      const result = convertMessages(paused, { resume: [approve], pendingApprovals: [] });
      expect(result.resumeErrors).toEqual([]);
      expect(result.resumeWarnings).toEqual(['Ignored the resume for "tc1": that call is not waiting for approval.']);
      expect(result.messages.at(-1)).toEqual({
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "tc1", toolName: "issue_refund", output: { type: "text", value: INTERRUPTED } },
        ],
      });
    });

    it("keeps a recorded approval waiting when the request lost the call's marker", () => {
      const unmarked: Message[] = [
        user("u1", "Refund order A1"),
        { id: "a1", role: "assistant", toolCalls: [call("tc1", "issue_refund", { order: "A1" })] },
      ];
      expect(convertMessages(unmarked, { pendingApprovals: recorded }).resumeErrors).toEqual([
        'The thread has approvals waiting for an answer, and the request\'s resume does not answer "tc1".',
      ]);
      expect(convertMessages(unmarked, { resume: [approve], pendingApprovals: recorded }).resumeErrors).toEqual([
        'Cannot resume "tc1": the request lost the call\'s approval marker (its encryptedValue).',
      ]);
    });
  });

  it("ignores a replayed resume for a call that already has its result", () => {
    const result = convertMessages(
      [...paused, { id: "t1", role: "tool", toolCallId: "tc1", content: "refunded" }],
      { resume: [approve] },
    );
    expect(result.resumeErrors).toEqual([]);
    expect(result.messages.at(-1)!.content).toHaveLength(1);
  });

  it("ignores a resume for an unknown interrupt, with a warning", () => {
    const result = convertMessages(paused, {
      resume: [approve, { interruptId: "nope", status: "resolved", payload: { approved: true } }],
    });
    expect(result.resumeErrors).toEqual([]);
    expect(result.resumeWarnings).toEqual(['Ignored the resume for "nope": no such interrupt in this thread.']);
    expect(result.resumed).toEqual(["tc1"]);
  });

  it("rejects a partial resume", () => {
    const result = convertMessages(
      [
        user("u1", "Refund A1 and B2"),
        {
          id: "a1",
          role: "assistant",
          toolCalls: [gated("tc1", "issue_refund", { order: "A1" }), gated("tc2", "issue_refund", { order: "B2" })],
        },
      ],
      { resume: [approve] },
    );
    expect(result.resumeErrors).toEqual([
      'The thread has approvals waiting for an answer, and the request\'s resume does not answer "tc2".',
    ]);
  });

  it.each([
    ["a bare value", { chosen_label: "Mon 10:00" }],
    ["a value without a decision", { value: { chosen_label: "Mon 10:00" } }],
    ["a string", "yes"],
    ["null", null],
    ["an approved that is not a boolean", { approved: "false" }],
    ["a misspelled decision", { aproved: false }],
  ])("refuses %s as an answer", (_name, payload) => {
    const result = convertMessages(paused, { resume: [{ interruptId: "tc1", status: "resolved", payload }] });
    expect(result.resumeErrors).toEqual(['Resume for interrupt "tc1" needs a payload of { approved: boolean }.']);
    expect(result.resumed).toEqual([]);
  });

  it("refuses a resolved answer without a payload", () => {
    const result = convertMessages(paused, { resume: [{ interruptId: "tc1", status: "resolved" }] });
    expect(result.resumeErrors).toEqual(['Resume for interrupt "tc1" needs a payload of { approved: boolean }.']);
    expect(result.resumed).toEqual([]);
  });

  it("keeps the value sent beside an approval, with the call's tool", () => {
    const value = { chosen_label: "Mon 10:00" };
    const result = convertMessages(paused, {
      resume: [{ interruptId: "tc1", status: "resolved", payload: { approved: true, value } }],
    });
    expect(result.resumeErrors).toEqual([]);
    expect(result.resumed).toEqual(["tc1"]);
    expect(result.answers).toEqual(new Map([["tc1", { toolName: "issue_refund", value }]]));
  });

  it("records an approval that carries no value", () => {
    const result = convertMessages(paused, { resume: [approve] });
    expect(result.answers).toEqual(new Map([["tc1", { toolName: "issue_refund" }]]));
    expect("value" in result.answers.get("tc1")!).toBe(false);
  });

  it("keeps no value for a denied call", () => {
    const result = convertMessages(paused, {
      resume: [{ interruptId: "tc1", status: "resolved", payload: { approved: false, value: { chosen_label: "x" } } }],
    });
    expect(result.resumed).toEqual(["tc1"]);
    expect(result.answers).toEqual(new Map());
    expect(result.denials).toEqual(new Map([["tc1", REJECTED]]));
  });
});

describe("approvalResponseSchema", () => {
  /** Follows a local `$ref` (a JSON Pointer) from the schema's root. */
  const resolve = (root: unknown, ref: string) =>
    ref
      .replace(/^#/, "")
      .split("/")
      .slice(1)
      .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"))
      .reduce((node: any, token) => node?.[token], root);

  it("keeps a value schema's references pointing at its own definitions", () => {
    const schema: any = approvalResponseSchema({
      $ref: "#/definitions/Slot",
      definitions: { Slot: { type: "string" } },
    });

    expect(resolve(schema, schema.anyOf[1].properties.value.$ref)).toEqual({ type: "string" });
  });

  it("applies the value schema only to an approval, so a denial may carry any value", () => {
    const schema: any = approvalResponseSchema({ type: "string" });

    expect(schema.properties).toEqual({ approved: { type: "boolean" } });
    expect(schema.anyOf).toEqual([
      { properties: { approved: { enum: [false] } } },
      { properties: { approved: { enum: [true] }, value: { type: "string" } }, required: ["value"] },
    ]);
  });

  it("asks for the value in words every draft from 4 on knows", () => {
    // A draft-4 or draft-6 validator, reduced to the keywords those drafts
    // define. It skips the ones it does not know, `if` and `then` among them.
    const accepts = (schema: any, data: any): boolean => {
      const isObject = typeof data === "object" && data !== null && !Array.isArray(data);
      if (schema.type === "object" && !isObject) return false;
      if (schema.type === "string" && typeof data !== "string") return false;
      if (schema.type === "boolean" && typeof data !== "boolean") return false;
      if (schema.enum && !schema.enum.includes(data)) return false;
      if (isObject && schema.required?.some((key: string) => !(key in data))) return false;
      if (isObject && Object.entries(schema.properties ?? {}).some(([key, sub]) => key in data && !accepts(sub, data[key]))) {
        return false;
      }
      if (schema.anyOf && !schema.anyOf.some((sub: unknown) => accepts(sub, data))) return false;
      return true;
    };
    const draft6 = "http://json-schema.org/draft-06/schema#";
    const schema: any = approvalResponseSchema({ $schema: draft6, type: "string" });

    expect(schema.$schema).toBe(draft6);
    expect(accepts(schema, { approved: true, value: "Mon 10:00" })).toBe(true);
    expect(accepts(schema, { approved: true })).toBe(false);
    expect(accepts(schema, { approved: true, value: 10 })).toBe(false);
    expect(accepts(schema, { approved: false })).toBe(true);
    expect(accepts(schema, { approved: false, value: 10 })).toBe(true);
    expect(accepts(schema, { value: "Mon 10:00" })).toBe(false);
  });

  it("declares the value schema's dialect on the response schema", () => {
    const draft7 = "http://json-schema.org/draft-07/schema#";
    const schema: any = approvalResponseSchema({ $schema: draft7, type: "string" });

    expect(schema.$schema).toBe(draft7);
    expect(schema.anyOf[1].properties.value).toEqual({ type: "string" });
  });

  it("moves the references inside draft-7 dependencies", () => {
    const schema: any = approvalResponseSchema({
      type: "object",
      dependencies: { default: { $ref: "#/definitions/Slot" } },
      definitions: { Slot: { type: "string" } },
    });

    expect(resolve(schema, schema.anyOf[1].properties.value.dependencies.default.$ref)).toEqual({ type: "string" });
  });

  it("leaves the references inside a value schema with its own $id as they are", () => {
    const value = {
      $id: "urn:slot",
      type: "object",
      properties: { label: { $ref: "#/definitions/Label" } },
      definitions: { Label: { type: "string" } },
    };
    const schema: any = approvalResponseSchema(value);
    const slot = schema.anyOf[1].properties.value;

    // The value is its own resource: its references resolve within it.
    expect(resolve(slot, slot.properties.label.$ref)).toEqual({ type: "string" });
  });

  it("leaves the references inside a draft-4 value schema with its own id as they are", () => {
    const value = {
      $schema: "http://json-schema.org/draft-04/schema#",
      id: "urn:slot",
      type: "object",
      properties: { label: { $ref: "#/definitions/Label" } },
      definitions: { Label: { type: "string" } },
    };
    const schema: any = approvalResponseSchema(value);
    const slot = schema.anyOf[1].properties.value;

    expect(resolve(slot, slot.properties.label.$ref)).toEqual({ type: "string" });
  });

  it("treats id as a plain keyword after draft 4", () => {
    const schema: any = approvalResponseSchema({
      id: "urn:slot",
      type: "object",
      properties: { label: { $ref: "#/definitions/Label" } },
      definitions: { Label: { type: "string" } },
    });

    expect(resolve(schema, schema.anyOf[1].properties.value.properties.label.$ref)).toEqual({ type: "string" });
  });

  it("moves references around a nested resource, and leaves the ones inside it", () => {
    const schema: any = approvalResponseSchema({
      type: "object",
      properties: {
        label: {
          $id: "urn:label",
          type: "object",
          properties: { text: { $ref: "#/definitions/Text" } },
          definitions: { Text: { type: "string" } },
        },
        count: { $ref: "#/definitions/Count" },
      },
      definitions: { Count: { type: "number" } },
    });
    const { label, count } = schema.anyOf[1].properties.value.properties;

    expect(resolve(label, label.properties.text.$ref)).toEqual({ type: "string" });
    expect(resolve(schema, count.$ref)).toEqual({ type: "number" });
  });

  it("points a value schema's reference to itself at the value", () => {
    const value = {
      type: "object",
      properties: { next: { $ref: "#" }, tag: { const: { $ref: "#" } } },
    };
    const schema: any = approvalResponseSchema(value);

    expect(resolve(schema, schema.anyOf[1].properties.value.properties.next.$ref)).toBe(schema.anyOf[1].properties.value);
    // A value in `const` is data, not a schema: it stays as it was.
    expect(schema.anyOf[1].properties.value.properties.tag).toEqual({ const: { $ref: "#" } });
    expect(value.properties.next.$ref).toBe("#");
  });
});
