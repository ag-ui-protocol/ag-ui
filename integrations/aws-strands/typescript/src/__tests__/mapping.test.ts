/**
 * Unit, determinism, and parity tests for the sandbox-safe
 * `@ag-ui/aws-strands/mapping` subpath.
 */

import { describe, it, expect, vi } from "vitest";
import { EventType, PROTOCOL_VERSION, type BaseEvent } from "@ag-ui/core";
import {
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  type AgentStreamEvent,
} from "@strands-agents/sdk";

import {
  A2UI_STREAM_KEY,
  ABNORMAL_STOP_REASONS,
  CITATIONS_METADATA_KEY,
  CitationAccumulator,
  FrontendToolIdentityError,
  INTERRUPT_CANCELLED,
  RAW_SKIPPED_EVENT_KINDS,
  RAW_STRIPPED_EVENT_KEYS,
  StrandsEventMapper,
  TOOL_APPROVAL_NAME_PREFIX,
  buildAgentStoppedEvent,
  buildContextExtras,
  buildRunErrorEvent,
  buildRunStartedEvent,
  buildRunUsageField,
  buildSnapshotMessages,
  buildStateSnapshotPayload,
  buildToolResultContent,
  citationMetadata,
  coerceText,
  collapseEventToChunk,
  collapseToChunkEvents,
  copyCitationMetadata,
  discardOrphanCitations,
  drainPendingToolCalls,
  encodeBase64,
  extractToolResultData,
  flattenContentToText,
  formatStepName,
  getStrandsEventKind,
  isAssembledContentBlock,
  isPlainStateObject,
  isProxyTool,
  isToolApprovalInterrupt,
  jsonRoundTrip,
  mapStrandsStream,
  normalizePredictState,
  predictStateMappingToPayload,
  sanitizeRawEvent,
  serializeToolResultData,
  strandsInterruptToAgui,
  strandsModelIdentity,
  tokenUsageFromStrandsUsage,
  unwrapStrandsEvent,
  type Logger,
} from "../mapping";
import { PROXY_MARKER } from "../pure-utils";
import { collect, minimalRunInput, scriptedStrandsAgent } from "./helpers";

function silentLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      debug() {},
      warn(msg: string) {
        warnings.push(msg);
      },
      error(msg: string) {
        warnings.push(msg);
      },
    },
  };
}

describe("StrandsEventMapper — lifecycle & snapshots", () => {
  it("emits RUN_STARTED, filtered initial STATE_SNAPSHOT, and initial MESSAGES_SNAPSHOT", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      state: { step: 1, messages: [{ role: "tool", content: "ignored" }] },
      messages: [
        { id: "u1", role: "user", content: "hello" },
        { id: "s1", role: "system", content: "dropped" },
      ],
    });

    const started = mapper.start();
    expect(started).toEqual([
      {
        type: EventType.RUN_STARTED,
        threadId: "t-1",
        runId: "r-1",
        protocolVersion: PROTOCOL_VERSION,
      },
      {
        type: EventType.STATE_SNAPSHOT,
        snapshot: { step: 1 },
      },
      {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [{ id: "u1", role: "user", content: "hello" }],
      },
    ]);
    // Calling start() a second time is a no-op.
    expect(mapper.start()).toEqual([]);
  });

  it("omits initial STATE_SNAPSHOT for non-plain state and omits MESSAGES_SNAPSHOT when disabled or empty", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      state: ["not-a-plain-object"],
      messages: [{ id: "u1", role: "user", content: "hi" }],
      emitMessagesSnapshot: false,
      emitFinalStateSnapshot: false,
    });

    expect(mapper.start()).toEqual([
      {
        type: EventType.RUN_STARTED,
        threadId: "t-1",
        runId: "r-1",
        protocolVersion: PROTOCOL_VERSION,
      },
    ]);
    expect(mapper.finish()).toEqual([
      {
        type: EventType.RUN_FINISHED,
        threadId: "t-1",
        runId: "r-1",
        outcome: { type: "success" },
      },
    ]);
  });

  it("produces 100% deterministic IDs by default across replays with the same runId", () => {
    const script = [
      {
        type: "modelStreamUpdateEvent",
        event: {
          type: "modelContentBlockDeltaEvent",
          delta: { type: "reasoningContentDelta", text: "thinking..." },
        },
      },
      { type: "modelContentBlockStopEvent" },
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "Answer." },
      },
      {
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: "lookup" },
      },
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: '{"q":"ag-ui"}' },
      },
      { type: "modelContentBlockStopEvent" },
    ];

    const runOnce = () => {
      const m = new StrandsEventMapper({
        threadId: "t-replay",
        runId: "run-deterministic-42",
        messages: [{ id: "", role: "user", content: "go" }],
      });
      const events: BaseEvent[] = [...m.start()];
      for (const ev of script) events.push(...m.mapEvent(ev));
      events.push(...m.finish());
      return events;
    };

    const first = runOnce();
    const second = runOnce();
    expect(first).toEqual(second);
    // Generated IDs stay scoped to runId so different runs never collide.
    const startEvt = first.find(
      (e) => e.type === EventType.TEXT_MESSAGE_START,
    ) as unknown as { messageId: string };
    expect(startEvt.messageId).toMatch(/^run-deterministic-42-/);
  });

  it("uses caller-supplied generateId (e.g. Temporal uuid4) for every generated ID", () => {
    let n = 0;
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      generateId: () => `wf-uuid-${++n}`,
      messages: [{ id: "", role: "user", content: "hi" }],
    });

    const events: BaseEvent[] = [
      ...mapper.start(),
      ...mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "reasoningContentDelta", text: "plan" },
      }),
      ...mapper.mapEvent({ type: "modelContentBlockStopEvent" }),
      ...mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "done" },
      }),
      ...mapper.finish(),
    ];

    const snapshot = events.find(
      (e) => e.type === EventType.MESSAGES_SNAPSHOT,
    ) as unknown as { messages: Array<{ id: string }> };
    const reasoningStart = events.find(
      (e) => e.type === EventType.REASONING_START,
    ) as unknown as { messageId: string };
    const textStart = events.find(
      (e) => e.type === EventType.TEXT_MESSAGE_START,
    ) as unknown as { messageId: string };

    expect(snapshot.messages[0]!.id).toBe("wf-uuid-1");
    expect(textStart.messageId).toBe("wf-uuid-2");
    expect(reasoningStart.messageId).toBe("wf-uuid-3");
  });
});

describe("StrandsEventMapper — text, citations, and reasoning", () => {
  it("streams text deltas wrapped in modelStreamUpdateEvent and attaches citations mid-stream and on close", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
    });

    const e1 = mapper.mapEvent({
      type: "modelStreamUpdateEvent",
      event: {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "Revenue grew 12%." },
      },
    });
    expect(e1).toEqual([
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "r-1-1",
        role: "assistant",
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "r-1-1",
        delta: "Revenue grew 12%.",
      },
    ]);
    expect(mapper.hasOpenTextMessage).toBe(true);

    // Citations delta is consumed (never emitted as RAW) and published on next delta + close.
    const e2 = mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: {
        type: "citationsDelta",
        citations: [
          {
            title: "Q4.pdf",
            sourceContent: [{ text: "12% YoY" }],
            location: {
              documentPage: { documentIndex: 0, start: 2, end: 2 },
            },
          },
        ],
      },
    });
    expect(e2).toEqual([]);

    const e3 = mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "textDelta", text: " Details follow." },
    });
    expect(e3).toHaveLength(1);
    expect(e3[0]).toMatchObject({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "r-1-1",
      delta: " Details follow.",
      metadata: {
        [CITATIONS_METADATA_KEY]: [
          {
            title: "Q4.pdf",
            sourceContent: [{ text: "12% YoY" }],
            location: {
              type: "documentPage",
              documentIndex: 0,
              start: 2,
              end: 2,
            },
            textOffset: 17,
          },
        ],
      },
    });

    const finished = mapper.finish({ emitFinalStateSnapshot: false });
    const textEnd = finished.find(
      (e) => e.type === EventType.TEXT_MESSAGE_END,
    ) as unknown as {
      metadata?: { citations?: Array<{ title?: string }> };
    };
    const msgSnap = finished.find(
      (e) => e.type === EventType.MESSAGES_SNAPSHOT,
    ) as unknown as {
      messages: Array<{
        role: string;
        content: string;
        metadata?: { citations?: Array<{ title?: string }> };
      }>;
    };
    expect(textEnd.metadata?.citations?.[0]?.title).toBe("Q4.pdf");
    expect(msgSnap.messages[0]).toMatchObject({
      role: "assistant",
      content: "Revenue grew 12%. Details follow.",
    });
    // Event metadata and snapshot metadata must be independent copies.
    expect(textEnd.metadata).not.toBe(msgSnap.messages[0]!.metadata);
  });

  it("discards orphan citations with a warning when no assistant text message opened", () => {
    const { logger, warnings } = silentLogger();
    const mapper = new StrandsEventMapper({
      threadId: "t-orphan",
      runId: "r-1",
      logger,
    });

    expect(
      mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: {
          type: "citationsDelta",
          citations: [{ title: "orphan.pdf" }],
        },
      }),
    ).toEqual([]);

    mapper.flush();
    expect(warnings.some((w) => w.includes("Dropping 1 citation(s)"))).toBe(
      true,
    );
  });

  it("maps reasoning text, redactedContent bytes without Buffer, and skips reasoningSignatureEvent", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
    });

    const r1 = mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "reasoningContentDelta", text: "step 1" },
    });
    expect(r1).toEqual([
      { type: EventType.REASONING_START, messageId: "r-1-2" },
      {
        type: EventType.REASONING_MESSAGE_START,
        messageId: "r-1-2",
        role: "reasoning",
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: "r-1-2",
        delta: "step 1",
      },
    ]);
    expect(mapper.hasOpenReasoning).toBe(true);

    // Redacted reasoning bytes encoded via pure JS base64.
    const r2 = mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: {
        type: "reasoningContentDelta",
        redactedContent: new Uint8Array([0, 1, 2, 255]),
      },
    });
    expect(r2).toEqual([
      {
        type: EventType.REASONING_ENCRYPTED_VALUE,
        subtype: "message",
        entityId: "r-1-2",
        encryptedValue: "AAEC/w==",
      },
    ]);

    // Reasoning signature is ignored silently.
    expect(
      mapper.mapEvent({ type: "reasoningSignatureEvent", signature: "sig" }),
    ).toEqual([]);

    // Content block stop closes reasoning cleanly.
    expect(mapper.mapEvent({ type: "modelContentBlockStopEvent" })).toEqual([
      { type: EventType.REASONING_MESSAGE_END, messageId: "r-1-2" },
      { type: EventType.REASONING_END, messageId: "r-1-2" },
    ]);
    expect(mapper.hasOpenReasoning).toBe(false);
  });
});

describe("StrandsEventMapper — tool calls, results, PredictState, and frontend identity", () => {
  it("streams tool calls with PredictState, closes prior text, rotates messageId, and deduplicates assembled ToolUseBlock", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      toolBehaviors: {
        write_doc: {
          predictState: {
            stateKey: "document",
            tool: "write_doc",
            toolArgument: "body",
          },
        },
      },
    });

    mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "textDelta", text: "Drafting now." },
    });

    expect(
      mapper.mapEvent({
        type: "modelContentBlockStartEvent",
        start: {
          type: "toolUseStart",
          name: "write_doc",
          toolUseId: "tu-1",
        },
      }),
    ).toEqual([]);

    const delta1 = mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "toolUseInputDelta", input: '{"body":"hel' },
    });
    expect(delta1.map((e) => e.type)).toEqual([
      EventType.TEXT_MESSAGE_END,
      EventType.MESSAGES_SNAPSHOT,
      EventType.CUSTOM,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
    ]);
    expect(delta1[2]).toEqual({
      type: EventType.CUSTOM,
      name: "PredictState",
      value: [
        { state_key: "document", tool: "write_doc", tool_argument: "body" },
      ],
    });
    const toolStart = delta1[3] as unknown as {
      toolCallId: string;
      parentMessageId: string;
    };
    expect(toolStart.toolCallId).toBe("tu-1");
    // parentMessageId rotated past the closed text message ("r-1-1").
    expect(toolStart.parentMessageId).not.toBe("r-1-1");

    const delta2 = mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "toolUseInputDelta", input: 'lo"}' },
    });
    expect(delta2).toEqual([
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "tu-1", delta: 'lo"}' },
    ]);

    const stopEvents = mapper.mapEvent({ type: "modelContentBlockStopEvent" });
    expect(stopEvents.map((e) => e.type)).toEqual([
      EventType.TOOL_CALL_END,
      EventType.MESSAGES_SNAPSHOT,
    ]);

    // Re-delivered assembled ToolUseBlock is a no-op (no duplicate events).
    const redelivery = mapper.mapEvent({
      type: "contentBlockEvent",
      contentBlock: {
        type: "toolUseBlock",
        name: "write_doc",
        toolUseId: "tu-1",
        input: { body: "hello" },
      },
    });
    expect(redelivery).toEqual([]);
  });

  it("handles zero-argument tools (start + stop without deltas) and standalone non-streaming ToolUseBlock", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      emitMessagesSnapshot: false,
    });

    mapper.mapEvent({
      type: "modelContentBlockStartEvent",
      start: { type: "toolUseStart", name: "ping", toolUseId: "tu-zero" },
    });
    const zeroArg = mapper.mapEvent({ type: "modelContentBlockStopEvent" });
    expect(zeroArg.map((e) => e.type)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
    ]);
    expect((zeroArg[1] as unknown as { delta: string }).delta).toBe("{}");

    const standalone = mapper.mapEvent({
      type: "contentBlockEvent",
      contentBlock: {
        type: "toolUseBlock",
        name: "get_time",
        toolUseId: "tu-burst",
        input: { tz: "UTC" },
      },
    });
    expect(standalone.map((e) => e.type)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
    ]);
    expect((standalone[1] as unknown as { delta: string }).delta).toBe(
      '{"tz":"UTC"}',
    );
  });

  it("suppresses duplicate tool call events for pendingToolResultIds", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      pendingToolResultIds: ["tu-pending"],
    });

    mapper.mapEvent({
      type: "modelContentBlockStartEvent",
      start: {
        type: "toolUseStart",
        name: "ask_user",
        toolUseId: "tu-pending",
      },
    });
    expect(
      mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: '{"q":"ok?"}' },
      }),
    ).toEqual([]);
    expect(mapper.mapEvent({ type: "modelContentBlockStopEvent" })).toEqual([]);
  });

  it("enforces frontend tool identity rules and calls onNewFrontendCall", () => {
    const admitted: string[] = [];
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      frontendToolNames: ["client_confirm"],
      priorToolCallIds: ["tu-old"],
      onNewFrontendCall: (id) => admitted.push(id),
    });

    // Valid new frontend tool call.
    mapper.mapEvent({
      type: "contentBlockEvent",
      contentBlock: {
        type: "toolUseBlock",
        name: "client_confirm",
        toolUseId: "tu-fresh",
        input: {},
      },
    });
    expect(admitted).toEqual(["tu-fresh"]);

    // Missing native toolUseId -> FrontendToolIdentityError.
    mapper.mapEvent({
      type: "modelContentBlockStartEvent",
      start: { type: "toolUseStart", name: "client_confirm" },
    });
    expect(() =>
      mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: "{}" },
      }),
    ).toThrow(FrontendToolIdentityError);

    // Reused ID from prior history -> FrontendToolIdentityError.
    expect(() =>
      mapper.mapEvent({
        type: "contentBlockEvent",
        contentBlock: {
          type: "toolUseBlock",
          name: "client_confirm",
          toolUseId: "tu-old",
          input: {},
        },
      }),
    ).toThrow(FrontendToolIdentityError);

    // Duplicate ID within the same run -> FrontendToolIdentityError.
    expect(() =>
      mapper.mapEvent({
        type: "contentBlockEvent",
        contentBlock: {
          type: "toolUseBlock",
          name: "client_confirm",
          toolUseId: "tu-fresh",
          input: {},
        },
      }),
    ).toThrow(FrontendToolIdentityError);
  });

  it("maps afterToolCallEvent for live TextBlock, JSON-serialized text, json blocks, void results, and skips proxy tools", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
    });

    // Proxy tool placeholder is skipped completely.
    expect(
      mapper.mapEvent({
        type: "afterToolCallEvent",
        toolUse: { toolUseId: "tu-proxy", name: "fe_tool" },
        tool: { [PROXY_MARKER]: true },
        result: {
          content: [{ type: "textBlock", text: "Forwarded to client" }],
        },
      }),
    ).toEqual([]);

    // Plain JSON-serialized text block (typical Temporal payload across activity boundary).
    const res1 = mapper.mapEvent({
      type: "afterToolCallEvent",
      toolUse: { toolUseId: "tu-1", name: "weather" },
      result: { content: [{ text: '{"temp":21}' }] },
    });
    expect(res1.map((e) => e.type)).toEqual([
      EventType.TOOL_CALL_RESULT,
      EventType.MESSAGES_SNAPSHOT,
    ]);
    expect(res1[0]).toMatchObject({
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: "tu-1",
      content: '{"temp":21}',
    });

    // Void result emits empty string content.
    const res2 = mapper.mapEvent({
      type: "afterToolCallEvent",
      toolUse: { toolUseId: "tu-2", name: "noop" },
      result: { content: [] },
    });
    expect(res2[0]).toMatchObject({
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: "tu-2",
      content: "",
    });
  });

  it("maps toolStreamEvent state updates and A2UI stream payloads", () => {
    const mapper = new StrandsEventMapper({ threadId: "t-1", runId: "r-1" });

    expect(
      mapper.mapEvent({
        type: "toolStreamUpdateEvent",
        event: { type: "toolStreamEvent", data: { state: { progress: 50 } } },
      }),
    ).toEqual([{ type: EventType.STATE_SNAPSHOT, snapshot: { progress: 50 } }]);

    expect(
      mapper.mapEvent({
        type: "toolStreamEvent",
        data: {
          [A2UI_STREAM_KEY]: {
            kind: "start",
            toolCallId: "a2ui-1",
          },
        },
      }),
    ).toEqual([
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "a2ui-1",
        toolCallName: "render_a2ui",
      },
    ]);
    expect(
      mapper.mapEvent({
        type: "toolStreamEvent",
        data: {
          [A2UI_STREAM_KEY]: {
            kind: "args",
            toolCallId: "a2ui-1",
            delta: '{"surface":1}',
          },
        },
      }),
    ).toEqual([
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "a2ui-1",
        delta: '{"surface":1}',
      },
    ]);
    expect(
      mapper.mapEvent({
        type: "toolStreamEvent",
        data: { [A2UI_STREAM_KEY]: { kind: "end", toolCallId: "a2ui-1" } },
      }),
    ).toEqual([{ type: EventType.TOOL_CALL_END, toolCallId: "a2ui-1" }]);

    // Non-state/non-A2UI tool stream payloads produce no events.
    expect(
      mapper.mapEvent({
        type: "toolStreamEvent",
        data: { progress: 42 },
      }),
    ).toEqual([]);
  });
});

describe("StrandsEventMapper — multi-agent, usage, stop reasons, RAW, flush, finish, error, chunk mode", () => {
  it("maps multi-agent step, handoff, and nodeStreamUpdateEvent with per-node model usage", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-ma",
      runId: "r-ma",
      emitMessagesSnapshot: false,
      emitFinalStateSnapshot: false,
    });

    class BedrockModel {
      getConfig() {
        return { modelId: "amazon.nova-pro-v1:0" };
      }
    }

    const events: BaseEvent[] = [
      ...mapper.start(),
      ...mapper.mapEvent({
        type: "beforeNodeCallEvent",
        nodeId: "researcher",
        nodeType: "multiAgent",
      }),
      ...mapper.mapEvent({
        type: "nodeStreamUpdateEvent",
        nodeId: "researcher",
        inner: {
          event: { type: "beforeModelCallEvent", model: new BedrockModel() },
        },
      }),
      ...mapper.mapEvent({
        type: "nodeStreamUpdateEvent",
        nodeId: "researcher",
        inner: {
          event: {
            type: "modelStreamUpdateEvent",
            event: {
              type: "modelContentBlockDeltaEvent",
              delta: { type: "textDelta", text: "Findings." },
            },
          },
        },
      }),
      ...mapper.mapEvent({
        type: "nodeStreamUpdateEvent",
        nodeId: "researcher",
        inner: {
          event: {
            type: "modelMetadataEvent",
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
              cacheReadInputTokens: 50,
            },
          },
        },
      }),
      ...mapper.mapEvent({
        type: "nodeStreamUpdateEvent",
        nodeId: "researcher",
        inner: {
          event: {
            type: "agentResultEvent",
            result: { stopReason: "guardrailIntervened" },
          },
        },
      }),
      ...mapper.mapEvent({
        type: "afterNodeCallEvent",
        nodeId: "researcher",
        nodeType: "multiAgent",
      }),
      ...mapper.mapEvent({
        type: "multiAgentHandoffEvent",
        source: "researcher",
        targets: ["writer"],
        message: "Pass draft",
      }),
      ...mapper.finish(),
    ];

    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.CUSTOM, // AgentStopped
      EventType.TEXT_MESSAGE_END,
      EventType.STEP_FINISHED,
      EventType.CUSTOM, // MultiAgentHandoff
      EventType.RUN_FINISHED,
    ]);

    expect(events[1]).toEqual({
      type: EventType.STEP_STARTED,
      stepName: "multiAgent:researcher",
    });
    expect(events[4]).toEqual({
      type: EventType.CUSTOM,
      name: "AgentStopped",
      value: { stop_reason: "guardrail_intervened" },
    });
    expect(events[7]).toEqual({
      type: EventType.CUSTOM,
      name: "MultiAgentHandoff",
      value: {
        from_nodes: ["researcher"],
        to_nodes: ["writer"],
        message: "Pass draft",
      },
    });
    // Bedrock inclusive cache folding: 100 + 50 = 150 inputTokens, 150 + 20 = 170 totalTokens.
    expect(events[8]).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "success" },
      usage: [
        {
          provider: "bedrock",
          model: "amazon.nova-pro-v1:0",
          inputTokens: 150,
          outputTokens: 20,
          totalTokens: 170,
          cachedInputTokens: 50,
        },
      ],
    });
  });

  it("forwards unmapped events as sanitized RAW, suppresses skipped/assembled events, and records single-agent usage", () => {
    const { logger } = silentLogger();
    const mapper = new StrandsEventMapper({
      threadId: "t-1",
      runId: "r-1",
      modelIdentity: { provider: "vercel", model: "demo-model" },
      logger,
    });

    // Lifecycle skipped events produce nothing.
    for (const kind of RAW_SKIPPED_EVENT_KINDS) {
      if (kind === "agentResultEvent") continue;
      expect(mapper.mapEvent({ type: kind })).toEqual([]);
    }

    // Assembled textBlock inside contentBlockEvent is suppressed from RAW.
    expect(
      mapper.mapEvent({
        type: "contentBlockEvent",
        contentBlock: { type: "textBlock", text: "already streamed" },
      }),
    ).toEqual([]);

    // modelMetadataEvent records usage AND forwards sanitized RAW without agent/invocationState.
    const metaOut = mapper.mapEvent({
      type: "modelMetadataEvent",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      metrics: { latencyMs: 33 },
      agent: { systemPrompt: "SECRET" },
      invocationState: { token: "SECRET" },
      requestState: { cookie: "SECRET" },
    });
    expect(metaOut).toEqual([
      {
        type: EventType.RAW,
        source: "strands",
        event: {
          type: "modelMetadataEvent",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          metrics: { latencyMs: 33 },
        },
      },
    ]);
    expect(mapper.usage).toHaveLength(1);
    expect(mapper.aggregatedUsage).toEqual([
      {
        provider: "vercel",
        model: "demo-model",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      },
    ]);

    // Cyclic unserializable event is dropped safely.
    const cyclic: Record<string, unknown> = { type: "customVendorEvent" };
    cyclic.self = cyclic;
    expect(mapper.mapEvent(cyclic)).toEqual([]);
  });

  it("drains pending tool calls on flush/finish and maps interrupts on finish()", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-int",
      runId: "r-int",
      emitMessagesSnapshot: false,
      emitFinalStateSnapshot: false,
    });

    // Leave a tool call open (started without contentBlockStop).
    mapper.mapEvent({
      type: "modelContentBlockStartEvent",
      start: { type: "toolUseStart", name: "delete_file", toolUseId: "tu-del" },
    });
    mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "toolUseInputDelta", input: '{"path":"/tmp/x"}' },
    });

    // Agent stopped with an approval interrupt + generic interrupt.
    mapper.mapEvent({
      type: "agentResultEvent",
      result: {
        stopReason: "interrupt",
        interrupts: [
          {
            id: "int-1",
            name: `${TOOL_APPROVAL_NAME_PREFIX}delete_file`,
            reason: {
              tool_name: "delete_file",
              tool_input: { path: "/tmp/x" },
              tool_use_id: "tu-del",
            },
          },
          {
            id: "int-2",
            name: "confirm_schedule",
            reason: { question: "Pick a time" },
          },
        ],
      },
    });

    const finished = mapper.finish();
    expect(finished[0]).toEqual({
      type: EventType.TOOL_CALL_END,
      toolCallId: "tu-del",
    });
    expect(finished[1]).toMatchObject({
      type: EventType.RUN_FINISHED,
      threadId: "t-int",
      runId: "r-int",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: "int-1",
            reason: "tool_call",
            message: "Approve call to delete_file?",
            toolCallId: "tu-del",
            metadata: {
              tool_name: "delete_file",
              tool_input: { path: "/tmp/x" },
              strandsName: "ag_ui:tool_call:delete_file",
            },
          },
          {
            id: "int-2",
            reason: "confirm_schedule",
            metadata: { reason: { question: "Pick a time" } },
          },
        ],
      },
    });
  });

  it("closes open streams and includes accumulated usage on error()", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-err",
      runId: "r-err",
      emitMessagesSnapshot: false,
    });

    mapper.mapEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "textDelta", text: "partial" },
    });
    mapper.mapEvent({
      type: "modelMetadataEvent",
      usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
    });

    const errEvents = mapper.error(new Error("model timed out"));
    expect(errEvents).toEqual([
      { type: EventType.TEXT_MESSAGE_END, messageId: "r-err-1" },
      {
        type: EventType.RUN_ERROR,
        message: "model timed out",
        code: "STRANDS_ERROR",
        usage: [{ inputTokens: 8, outputTokens: 4, totalTokens: 12 }],
      },
    ]);
  });

  it("supports emitChunkEvents mode and preserves trailing citation metadata", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-chunk",
      runId: "r-chunk",
      emitChunkEvents: true,
      emitMessagesSnapshot: false,
      emitFinalStateSnapshot: false,
    });

    const events: BaseEvent[] = [
      ...mapper.start(),
      ...mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "Fact." },
      }),
      ...mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: {
          type: "citationsDelta",
          citations: [{ title: "Source.md" }],
        },
      }),
      ...mapper.finish(),
    ];

    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_CHUNK, // start
      EventType.TEXT_MESSAGE_CHUNK, // delta
      EventType.TEXT_MESSAGE_CHUNK, // trailing metadata from dropped TEXT_MESSAGE_END
      EventType.RUN_FINISHED,
    ]);
    expect(events[3]).toEqual({
      type: EventType.TEXT_MESSAGE_CHUNK,
      messageId: "r-chunk-1",
      metadata: {
        [CITATIONS_METADATA_KEY]: [{ title: "Source.md", textOffset: 5 }],
      },
    });
  });
});

describe("mapStrandsStream", () => {
  it("streams events and captures generator return value (AgentResult with interrupts)", async () => {
    async function* fakeStream() {
      yield {
        type: "modelStreamUpdateEvent",
        event: {
          type: "modelContentBlockDeltaEvent",
          delta: { type: "textDelta", text: "Need approval." },
        },
      };
      return {
        stopReason: "interrupt",
        interrupts: [{ id: "i-1", name: "human_check", reason: "confirm?" }],
      };
    }

    const out: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(fakeStream(), {
      threadId: "t-s",
      runId: "r-s",
      emitMessagesSnapshot: false,
      emitFinalStateSnapshot: false,
    })) {
      out.push(ev);
    }

    expect(out.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(out[4]).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: "i-1",
            reason: "human_check",
            metadata: { reason: "confirm?" },
          },
        ],
      },
    });
  });

  it("classifies stream-thrown TypeErrors as foreign STRANDS_ERROR rather than ADAPTER_BUG", async () => {
    async function* failingStream() {
      yield {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "hi" },
      };
      throw new TypeError("provider stream blew up");
    }

    const out: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(failingStream(), {
      threadId: "t-f",
      runId: "r-f",
      emitMessagesSnapshot: false,
    })) {
      out.push(ev);
    }

    const runErr = out[out.length - 1] as unknown as {
      type: string;
      code: string;
      message: string;
    };
    expect(runErr).toEqual({
      type: EventType.RUN_ERROR,
      code: "STRANDS_ERROR",
      message: "provider stream blew up",
    });
  });
});

describe("standalone pure mapping helpers", () => {
  it("encodeBase64 matches Buffer.from(...).toString('base64') across all lengths and byte values", () => {
    const samples = [
      new Uint8Array([]),
      new Uint8Array([0]),
      new Uint8Array([0, 1]),
      new Uint8Array([0, 1, 2]),
      new Uint8Array([255, 254, 253, 252]),
      Uint8Array.from({ length: 256 }, (_, i) => i),
    ];
    for (const sample of samples) {
      expect(encodeBase64(sample)).toBe(Buffer.from(sample).toString("base64"));
    }
  });

  it("buildSnapshotMessages generates collision-free deterministic IDs without crypto", () => {
    const msgs = buildSnapshotMessages([
      { id: "msg-1", role: "user", content: "first" },
      { id: "", role: "assistant", content: "second" },
      {
        id: "",
        role: "tool",
        content: "ok",
        toolCallId: "tc-1",
        error: "warn",
        encryptedValue: "enc",
      } as never,
    ]);

    expect(msgs.map((m) => m.id)).toEqual(["msg-1", "msg-2", "msg-3"]);
    expect(msgs[2]).toEqual({
      id: "msg-3",
      role: "tool",
      content: "ok",
      toolCallId: "tc-1",
      error: "warn",
      encryptedValue: "enc",
    });
  });

  it("flattenContentToText, coerceText, and buildToolResultContent handle all shapes", () => {
    expect(flattenContentToText("hello")).toBe("hello");
    expect(
      flattenContentToText([
        { type: "text", text: "a" },
        { type: "textBlock", text: "b" },
        { text: "c" },
        { type: "image", source: { type: "url", value: "https://x" } },
      ]),
    ).toBe("a b c");
    expect(coerceText(null)).toBe("");
    expect(coerceText(42)).toBe("42");

    expect(buildToolResultContent('{"ok":true}')).toEqual({
      json: { ok: true },
    });
    expect(buildToolResultContent("plain")).toEqual({ text: "plain" });
    expect(buildToolResultContent("   ")).toEqual({
      text: "Tool executed successfully with no return value.",
    });
  });

  it("extractToolResultData & serializeToolResultData handle text, json, toJSON, and unserializable values", () => {
    const { logger } = silentLogger();
    expect(
      extractToolResultData([{ type: "textBlock", text: "{'a': 1}" }], {
        toolName: "py_tool",
        logger,
      }),
    ).toEqual({ a: 1 });
    expect(
      extractToolResultData([{ json: { nested: true } }], { logger }),
    ).toEqual({ nested: true });
    expect(
      extractToolResultData([{ toJSON: () => ({ image: { format: "png" } }) }]),
    ).toEqual({ image: { format: "png" } });
    expect(serializeToolResultData(null)).toBe("");
    expect(serializeToolResultData({ a: 1 })).toBe('{"a":1}');
    expect(() => serializeToolResultData({ n: BigInt(1) })).toThrow(
      /Tool result is not JSON serializable/,
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => serializeToolResultData(cyclic)).toThrow(
      /Tool result is not JSON serializable/,
    );
  });

  it("covers utility exports (state, unwrap, sanitize, chunk collapse, context, usage, citations, interrupts)", async () => {
    expect(isPlainStateObject({ a: 1 })).toBe(true);
    expect(isPlainStateObject([])).toBe(false);
    expect(buildStateSnapshotPayload({ a: 1, messages: [] })).toEqual({ a: 1 });
    expect(buildStateSnapshotPayload(null)).toBeUndefined();

    expect(
      unwrapStrandsEvent({
        type: "modelStreamUpdateEvent",
        event: { type: "x" },
      }),
    ).toEqual({ type: "x" });
    expect(
      isAssembledContentBlock({
        type: "contentBlockEvent",
        contentBlock: { type: "textBlock" },
      }),
    ).toBe(true);
    expect(getStrandsEventKind({ type: "hello" })).toBe("hello");
    expect(RAW_STRIPPED_EVENT_KEYS.has("agent")).toBe(true);
    expect(ABNORMAL_STOP_REASONS.get("contentFiltered")).toBe(
      "content_filtered",
    );
    expect(sanitizeRawEvent({ type: "x", agent: "secret", ok: 1 })).toEqual({
      type: "x",
      ok: 1,
    });

    expect(formatStepName({ nodeId: "n1" })).toBe("agent:n1");
    expect(buildAgentStoppedEvent("max_tokens")).toEqual({
      type: EventType.CUSTOM,
      name: "AgentStopped",
      value: { stop_reason: "max_tokens" },
    });
    expect(buildRunStartedEvent({ threadId: "t", runId: "r" })).toMatchObject({
      type: EventType.RUN_STARTED,
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(buildRunErrorEvent("boom", "STRANDS_ERROR")).toEqual({
      type: EventType.RUN_ERROR,
      message: "boom",
      code: "STRANDS_ERROR",
    });
    expect(buildRunUsageField([])).toEqual({});

    expect(
      collapseEventToChunk({
        type: EventType.TOOL_CALL_END,
        toolCallId: "tc1",
      } as BaseEvent),
    ).toBeUndefined();
    async function* evGen(): AsyncGenerator<BaseEvent, void, void> {
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m1",
        role: "assistant",
      } as BaseEvent;
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m1",
        delta: "hi",
      } as BaseEvent;
      yield { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as BaseEvent;
    }
    const chunks: BaseEvent[] = [];
    for await (const c of collapseToChunkEvents(evGen())) chunks.push(c);
    expect(chunks.map((c) => c.type)).toEqual([
      EventType.TEXT_MESSAGE_CHUNK,
      EventType.TEXT_MESSAGE_CHUNK,
    ]);

    expect(
      buildContextExtras({
        threadId: "t",
        runId: "r",
        context: [
          { description: "locale", value: "en-US" },
          { description: "__proto__", value: "bad" },
        ],
        forwardedProps: { org: "acme" },
      } as never),
    ).toEqual({
      context: Object.assign(Object.create(null), { locale: "en-US" }),
      forwardedProps: { org: "acme" },
    });
    expect(
      predictStateMappingToPayload({
        stateKey: "doc",
        tool: "edit",
        toolArgument: "text",
      }),
    ).toEqual({ state_key: "doc", tool: "edit", tool_argument: "text" });
    expect(
      normalizePredictState({
        stateKey: "doc",
        tool: "edit",
        toolArgument: "text",
      }),
    ).toHaveLength(1);

    expect(INTERRUPT_CANCELLED).toEqual({ cancelled: true });
    expect(
      isToolApprovalInterrupt({ name: `${TOOL_APPROVAL_NAME_PREFIX}rm` }),
    ).toBe(true);
    expect(
      strandsInterruptToAgui({
        id: "i-raw",
        name: `${TOOL_APPROVAL_NAME_PREFIX}odd`,
        reason: "non-object",
      }),
    ).toMatchObject({
      id: "i-raw",
      reason: "tool_call",
      metadata: { tool_name: "unknown", reason: "non-object" },
    });

    expect(
      tokenUsageFromStrandsUsage(
        { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        strandsModelIdentity({ constructor: { name: "VercelModel" } }),
      ),
    ).toEqual({
      provider: "vercel",
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });

    const acc = new CitationAccumulator(silentLogger().logger);
    acc.advance("abc");
    expect(
      acc.add({ type: "citationsDelta", citations: [{ title: "doc" }] }),
    ).toBe(true);
    const meta = acc.take();
    expect(citationMetadata(meta)).toEqual({ metadata: meta });
    expect(copyCitationMetadata(meta)).toEqual(meta);
    expect(jsonRoundTrip({ a: 1 })).toEqual({ a: 1 });
    expect(jsonRoundTrip({ a: Number.NaN })).toBeUndefined();
    const warnSpy = vi.fn();
    discardOrphanCitations(acc, "ctx", {
      debug() {},
      warn: warnSpy,
      error() {},
    });
    expect(warnSpy).not.toHaveBeenCalled();

    const seen = new Map([
      [
        "tc-open",
        {
          name: "x",
          args: "{}",
          input: {},
          emitted: false,
          strandsToolId: "tc-open",
          startEmitted: true,
          endEmitted: false,
        },
      ],
    ]);
    expect([...drainPendingToolCalls(seen)]).toEqual([
      { type: EventType.TOOL_CALL_END, toolCallId: "tc-open" },
    ]);
    expect(isProxyTool({ [PROXY_MARKER]: true })).toBe(true);
    expect(isProxyTool({})).toBe(false);
  });
});

describe("parity between StrandsAgent and StrandsEventMapper", () => {
  it("produces matching AG-UI event sequences for the same Strands stream", async () => {
    const strandsEvents: AgentStreamEvent[] = [
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "reasoningContentDelta", text: "thinking" },
      } as unknown as AgentStreamEvent,
      { type: "modelContentBlockStopEvent" } as unknown as AgentStreamEvent,
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "Checking weather." },
      } as unknown as AgentStreamEvent,
      {
        type: "modelContentBlockStartEvent",
        start: {
          type: "toolUseStart",
          name: "get_weather",
          toolUseId: "tu-w1",
        },
      } as unknown as AgentStreamEvent,
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: '{"city":"Seoul"}' },
      } as unknown as AgentStreamEvent,
      { type: "modelContentBlockStopEvent" } as unknown as AgentStreamEvent,
      new ToolUseBlock({
        name: "get_weather",
        toolUseId: "tu-w1",
        input: { city: "Seoul" },
      }) as unknown as AgentStreamEvent,
      {
        type: "afterToolCallEvent",
        toolUse: {
          toolUseId: "tu-w1",
          name: "get_weather",
          input: { city: "Seoul" },
        },
        result: new ToolResultBlock({
          toolUseId: "tu-w1",
          status: "success",
          content: [new TextBlock(JSON.stringify({ tempC: 18 }))],
        }),
      } as unknown as AgentStreamEvent,
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "It is 18C in Seoul." },
      } as unknown as AgentStreamEvent,
      {
        type: "modelMetadataEvent",
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      } as unknown as AgentStreamEvent,
    ];

    const input = minimalRunInput({
      threadId: "thread-1",
      runId: "r-parity",
      state: { unit: "C" },
      messages: [{ id: "u-1", role: "user", content: "Weather in Seoul?" }],
    });

    const agentEvents = await collect(
      scriptedStrandsAgent(strandsEvents),
      input,
    );

    const mapper = new StrandsEventMapper({
      threadId: input.threadId,
      runId: input.runId,
      state: input.state,
      messages: input.messages,
    });
    const mapperEvents: BaseEvent[] = [...mapper.start()];
    for (const ev of strandsEvents) mapperEvents.push(...mapper.mapEvent(ev));
    mapperEvents.push(...mapper.finish());

    expect(mapperEvents.map((e) => e.type)).toEqual(
      agentEvents.map((e) => e.type),
    );

    // Compare payloads with generated random IDs normalized.
    const normalizeIds = (events: BaseEvent[]) =>
      events.map((ev) => {
        const clone = JSON.parse(JSON.stringify(ev)) as Record<string, unknown>;
        if (typeof clone.messageId === "string") clone.messageId = "<id>";
        if (typeof clone.parentMessageId === "string")
          clone.parentMessageId = "<id>";
        if (Array.isArray(clone.messages)) {
          clone.messages = (
            clone.messages as Array<Record<string, unknown>>
          ).map((m) => ({
            ...m,
            id: m.id === "u-1" ? "u-1" : "<id>",
          }));
        }
        return clone;
      });

    expect(normalizeIds(mapperEvents)).toEqual(normalizeIds(agentEvents));
  });
});

describe("review regression coverage", () => {
  it("replaces tracked state on toolStreamEvent so terminal STATE_SNAPSHOT keeps latest state without reintroducing removed keys", () => {
    const mapper = new StrandsEventMapper({
      threadId: "t-state",
      runId: "r-state",
      state: { legacy: "initial", step: 1 },
      emitMessagesSnapshot: false,
    });

    expect(mapper.start()).toContainEqual({
      type: EventType.STATE_SNAPSHOT,
      snapshot: { legacy: "initial", step: 1 },
    });

    const firstToolState: Record<string, unknown> = { step: 2, temp: "yes" };
    expect(
      mapper.mapEvent({
        type: "toolStreamUpdateEvent",
        event: { type: "toolStreamEvent", data: { state: firstToolState } },
      }),
    ).toEqual([
      { type: EventType.STATE_SNAPSHOT, snapshot: { step: 2, temp: "yes" } },
    ]);
    // Mutating caller payload must not mutate mapper internal state.
    firstToolState.step = 999;
    expect(mapper.state).toEqual({ step: 2, temp: "yes" });

    // Second update removes `temp`; neither `legacy` nor `temp` should return.
    mapper.mapEvent({
      type: "toolStreamEvent",
      data: { state: { step: 3 } },
    });
    expect(mapper.state).toEqual({ step: 3 });

    // Non-plain state payloads do not corrupt tracked state.
    mapper.mapEvent({
      type: "toolStreamEvent",
      data: { state: null },
    });
    expect(mapper.state).toEqual({ step: 3 });

    const finished = mapper.finish();
    expect(finished[0]).toEqual({
      type: EventType.STATE_SNAPSHOT,
      snapshot: { step: 3 },
    });

    // Explicit finish({ state }) override still wins.
    const overridden = mapper.finish({ state: { custom: true } });
    expect(overridden[0]).toEqual({
      type: EventType.STATE_SNAPSHOT,
      snapshot: { custom: true },
    });
  });

  it("closes upstream iterator in mapStrandsStream on early consumer exit and on mapping errors while preserving original errors", async () => {
    // 1. Early consumer break closes upstream iterator.
    let earlyReturnCalls = 0;
    const earlyIterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next() {
            count++;
            if (count === 1) {
              return {
                done: false,
                value: {
                  type: "modelContentBlockDeltaEvent",
                  delta: { type: "textDelta", text: "first" },
                },
              };
            }
            return {
              done: false,
              value: {
                type: "modelContentBlockDeltaEvent",
                delta: { type: "textDelta", text: "second" },
              },
            };
          },
          async return() {
            earlyReturnCalls++;
            return { done: true, value: undefined };
          },
        };
      },
    };

    const collected: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(earlyIterable, {
      threadId: "t-early",
      runId: "r-early",
      emitMessagesSnapshot: false,
    })) {
      collected.push(ev);
      if (ev.type === EventType.TEXT_MESSAGE_CONTENT) break;
    }
    expect(earlyReturnCalls).toBe(1);
    expect(collected.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
    ]);

    // 2. Mapping error closes upstream iterator and preserves original error even if return() throws.
    let errorReturnCalls = 0;
    const mappingErrorIterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return {
              done: false,
              value: {
                type: "contentBlockEvent",
                contentBlock: {
                  type: "toolUseBlock",
                  name: "fe_confirm",
                  toolUseId: "",
                  input: {},
                },
              },
            };
          },
          async return() {
            errorReturnCalls++;
            throw new Error("secondary cleanup failure");
          },
        };
      },
    };

    const errEvents: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(mappingErrorIterable, {
      threadId: "t-map-err",
      runId: "r-map-err",
      frontendToolNames: ["fe_confirm"],
      emitMessagesSnapshot: false,
    })) {
      errEvents.push(ev);
    }
    expect(errorReturnCalls).toBe(1);
    expect(errEvents[errEvents.length - 1]).toMatchObject({
      type: EventType.RUN_ERROR,
      code: "FRONTEND_TOOL_IDENTITY_ERROR",
    });

    // 3. Normal completion does NOT call return() and forwards return value to finish().
    let normalReturnCalls = 0;
    const normalIterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        let done = false;
        return {
          async next() {
            if (!done) {
              done = true;
              return {
                done: true,
                value: {
                  stopReason: "interrupt",
                  interrupts: [{ id: "int-ok", name: "confirm" }],
                },
              };
            }
            return { done: true, value: undefined };
          },
          async return() {
            normalReturnCalls++;
            return { done: true, value: undefined };
          },
        };
      },
    };

    const normalEvents: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(normalIterable, {
      threadId: "t-norm",
      runId: "r-norm",
      emitMessagesSnapshot: false,
      emitFinalStateSnapshot: false,
    })) {
      normalEvents.push(ev);
    }
    expect(normalReturnCalls).toBe(0);
    expect(normalEvents[normalEvents.length - 1]).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: {
        type: "interrupt",
        interrupts: [{ id: "int-ok", reason: "confirm" }],
      },
    });

    // 4. Synchronous [Symbol.asyncIterator]() throw is wrapped as STRANDS_ERROR.
    const throwingOpenIterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        throw new TypeError("stream init failed");
      },
    };
    const openErrEvents: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(throwingOpenIterable, {
      threadId: "t-open-err",
      runId: "r-open-err",
      emitMessagesSnapshot: false,
    })) {
      openErrEvents.push(ev);
    }
    expect(openErrEvents.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_ERROR,
    ]);
    expect(openErrEvents[1]).toMatchObject({
      type: EventType.RUN_ERROR,
      code: "STRANDS_ERROR",
      message: "stream init failed",
    });

    // 5. Throwing iterator.return getter does not mask original mapping errors.
    const throwingReturnGetterIterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return {
              done: false,
              value: {
                type: "contentBlockEvent",
                contentBlock: {
                  type: "toolUseBlock",
                  name: "fe_confirm",
                  toolUseId: "",
                  input: {},
                },
              },
            };
          },
          get return() {
            throw new Error("return getter exploded");
          },
        } as unknown as AsyncIterator<unknown>;
      },
    };
    const getterErrEvents: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(throwingReturnGetterIterable, {
      threadId: "t-ret-getter",
      runId: "r-ret-getter",
      frontendToolNames: ["fe_confirm"],
      emitMessagesSnapshot: false,
    })) {
      getterErrEvents.push(ev);
    }
    expect(getterErrEvents[getterErrEvents.length - 1]).toMatchObject({
      type: EventType.RUN_ERROR,
      code: "FRONTEND_TOOL_IDENTITY_ERROR",
    });
  });

  it("reserves existing message IDs, nested toolCall IDs, and priorToolCallIds in default mapper ID factory", () => {
    const create = () =>
      new StrandsEventMapper({
        threadId: "t-ids",
        runId: "r",
        messages: [
          { id: "r-1", role: "user", content: "hi" },
          {
            id: "r-2",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "r-3",
                type: "function",
                function: { name: "lookup", arguments: "{}" },
              },
            ],
          },
          { id: "", role: "user", content: "missing id" },
        ],
        priorToolCallIds: ["r-4"],
      });

    const run = () => {
      const m = create();
      const events: BaseEvent[] = [
        ...m.start(),
        ...m.mapEvent({
          type: "modelContentBlockDeltaEvent",
          delta: { type: "textDelta", text: "Hello" },
        }),
        ...m.mapEvent({
          type: "modelContentBlockStartEvent",
          start: { type: "toolUseStart", name: "backend_op" },
        }),
        ...m.mapEvent({ type: "modelContentBlockStopEvent" }),
        ...m.finish({ emitFinalStateSnapshot: false }),
      ];
      return events;
    };

    const first = run();
    const second = run();
    expect(first).toEqual(second);

    const initialSnap = first.find(
      (e) => e.type === EventType.MESSAGES_SNAPSHOT,
    ) as unknown as { messages: Array<{ id: string }> };
    const textStart = first.find(
      (e) => e.type === EventType.TEXT_MESSAGE_START,
    ) as unknown as { messageId: string };
    const toolStart = first.find(
      (e) => e.type === EventType.TOOL_CALL_START,
    ) as unknown as { toolCallId: string };

    // r-1, r-2, r-3 (nested toolCall), and r-4 (priorToolCallIds) are all skipped.
    expect(initialSnap.messages[2]!.id).toBe("r-5");
    expect(textStart.messageId).toBe("r-6");
    expect(toolStart.toolCallId).toBe("r-7");
  });

  it("rejects non-string JSON.stringify results in serializeToolResultData via ForeignFault", async () => {
    expect(serializeToolResultData(null)).toBe("");
    expect(serializeToolResultData(undefined)).toBe("");

    const undefinedToJson = {
      toJSON() {
        return undefined;
      },
    };
    expect(() => serializeToolResultData(undefinedToJson)).toThrow(
      /Tool result is not JSON serializable/,
    );
    expect(() => serializeToolResultData(Symbol("opaque"))).toThrow(
      /Tool result is not JSON serializable/,
    );
    expect(() => serializeToolResultData(() => {})).toThrow(
      /Tool result is not JSON serializable/,
    );

    // Through mapStrandsStream this classifies as STRANDS_ERROR, never ADAPTER_BUG.
    async function* badResultStream() {
      yield {
        type: "afterToolCallEvent",
        toolUse: { toolUseId: "tu-bad", name: "bad_tool" },
        result: { content: [{ json: undefinedToJson }] },
      };
    }
    const events: BaseEvent[] = [];
    for await (const ev of mapStrandsStream(badResultStream(), {
      threadId: "t-ser",
      runId: "r-ser",
      emitMessagesSnapshot: false,
    })) {
      events.push(ev);
    }
    expect(events[events.length - 1]).toMatchObject({
      type: EventType.RUN_ERROR,
      code: "STRANDS_ERROR",
    });
    expect(
      (events[events.length - 1] as unknown as { message: string }).message,
    ).toContain("Tool result is not JSON serializable");
  });

  it("keeps logging silent by default on mapping exports and only logs when a logger is supplied", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});

    try {
      // Exercise every warning path without passing a logger.
      expect(
        extractToolResultData([{ type: "textBlock", text: "not valid json" }]),
      ).toBe("not valid json");

      const mapper = new StrandsEventMapper({
        threadId: "t-silent",
        runId: "r-silent",
      });
      mapper.mapEvent({
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: "bad_args", toolUseId: "tu-1" },
      });
      mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: "{not json" },
      });
      mapper.mapEvent({ type: "modelContentBlockStopEvent" });
      mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "citationsDelta", citations: [{ title: "orphan.pdf" }] },
      });
      mapper.mapEvent({
        type: "agentResultEvent",
        result: { stopReason: "guardrailIntervened" },
      });
      mapper.mapEvent({
        type: "nodeStreamUpdateEvent",
        nodeId: "n1",
        inner: {
          event: {
            type: "agentResultEvent",
            result: { stopReason: "contentFiltered" },
          },
        },
      });
      const cyclic: Record<string, unknown> = { type: "customUnserializable" };
      cyclic.self = cyclic;
      mapper.mapEvent(cyclic);
      mapper.flush();

      const acc = new CitationAccumulator();
      acc.add({ type: "citationsDelta", citations: [null] });
      acc.add({
        type: "citationsDelta",
        citations: [{ title: "dropped.pdf" }],
      });
      discardOrphanCitations(acc, "silent-ctx");
      copyCitationMetadata({
        citations: [{ textOffset: Number.NaN } as never],
      });
      strandsInterruptToAgui({
        id: "i-unclonable",
        name: `${TOOL_APPROVAL_NAME_PREFIX}op`,
        reason: { tool_name: "op", tool_input: { fn: () => {} } },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(debugSpy).not.toHaveBeenCalled();

      // Opt-in logger receives warnings when explicitly provided.
      const optIn = silentLogger();
      extractToolResultData([{ type: "textBlock", text: "not valid json" }], {
        toolName: "my_tool",
        logger: optIn.logger,
      });
      expect(optIn.warnings.length).toBeGreaterThan(0);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });
});
