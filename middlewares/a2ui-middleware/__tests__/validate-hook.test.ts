import { describe, expect, it, vi } from "vitest";
import {
  AbstractAgent,
  ActivitySnapshotEvent,
  BaseEvent,
  EventType,
  RunAgentInput,
  ToolCallResultEvent,
} from "@ag-ui/client";
import { from } from "rxjs";
import {
  A2UIMiddleware,
  A2UIMiddlewareConfig,
  A2UIValidateInput,
} from "../src/index";
import { collectEvents, createRunAgentInput } from "./test-utils";

const args = (variant: string, surfaceId = "greeting") =>
  JSON.stringify({
    surfaceId,
    components: [
      { id: "root", component: "Text", text: "Hello", variant: variant },
    ],
    data: { name: "Ada" },
  });

// Rejects the value a typical renderer-side catalog schema would reject.
const rejectBody1: A2UIMiddlewareConfig["validate"] = ({ components }) =>
  components
    .filter((c) => c.variant === "body1")
    .map((c) => `${c.id}: variant "body1" is not one of h1-h5, caption, body`);

const call = (id: string, payload: string, name = "render_a2ui") => [
  { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name },
  { type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: payload },
  { type: EventType.TOOL_CALL_END, toolCallId: id },
];

function turn(input: RunAgentInput, id: string, payload: string): BaseEvent[] {
  return [
    {
      type: EventType.RUN_STARTED,
      runId: input.runId,
      threadId: input.threadId,
    },
    ...call(id, payload),
    {
      type: EventType.RUN_FINISHED,
      runId: input.runId,
      threadId: input.threadId,
    },
  ];
}

/** Plays one render per round, then finishes with no further calls. */
class RoundsAgent extends AbstractAgent {
  calls = 0;
  constructor(private payloads: string[]) {
    super();
  }
  run(input: RunAgentInput) {
    const round = this.calls++;
    const payload = this.payloads[round];
    return from(
      payload === undefined
        ? turn(input, "unused", "").filter(
            (e) =>
              e.type === EventType.RUN_STARTED ||
              e.type === EventType.RUN_FINISHED,
          )
        : turn(input, `render-${round}`, payload),
    );
  }
}

async function run(
  validate: A2UIMiddlewareConfig["validate"],
  payloads: string[],
) {
  return collectEvents(
    new A2UIMiddleware({ validate }).run(
      createRunAgentInput(),
      new RoundsAgent(payloads),
    ),
  );
}
const results = (events: BaseEvent[]) =>
  events.filter(
    (e): e is ToolCallResultEvent => e.type === EventType.TOOL_CALL_RESULT,
  );
const content = (event: ToolCallResultEvent) =>
  JSON.parse(String(event.content));
const painted = (events: BaseEvent[]) =>
  events.some(
    (e) =>
      e.type === EventType.ACTIVITY_SNAPSHOT &&
      !!(e as ActivitySnapshotEvent).content.a2ui_operations,
  );

describe("validate hook", () => {
  it("fails a call the hook rejects and never paints it", async () => {
    const events = await run(rejectBody1, [args("body1")]);
    const [result] = results(events);
    expect(content(result)).toEqual({
      status: "failed",
      code: "a2ui_render_failed",
      error:
        'Invalid A2UI components: root: variant "body1" is not one of h1-h5, caption, body',
      errors: [
        {
          code: "custom_validation_failed",
          path: "components",
          message: 'root: variant "body1" is not one of h1-h5, caption, body',
        },
      ],
    });
    expect(result.metadata).toEqual({ "ag-ui:tool-result": { error: "" } });
    expect(painted(events)).toBe(false);
    const lifecycle = events.filter(
      (e): e is ActivitySnapshotEvent =>
        e.type === EventType.ACTIVITY_SNAPSHOT &&
        e.messageId === "a2ui-surface-render-0",
    );
    expect(lifecycle.at(-1)?.content).toMatchObject({ status: "failed" });
  });

  it("keeps the path of an issue the hook returns", async () => {
    const events = await run(
      () => ({
        path: "/components/0/variant",
        message: "Invalid enum value",
      }),
      [args("body1")],
    );
    expect(content(results(events)[0])).toMatchObject({
      status: "failed",
      error: "Invalid A2UI components: Invalid enum value",
      errors: [
        {
          code: "custom_validation_failed",
          path: "/components/0/variant",
          message: "Invalid enum value",
        },
      ],
    });
    expect(painted(events)).toBe(false);
  });

  it.each([
    ["passes", rejectBody1],
    ["returns an empty list", () => []],
    ["is not set", undefined],
  ])("renders a call when the hook %s", async (_, validate) => {
    const events = await run(validate, [args("body")]);
    expect(results(events).map(content)).toEqual([{ status: "rendered" }]);
    expect(painted(events)).toBe(true);
  });

  it("rejects with the message of a thrown error", async () => {
    const events = await run(() => {
      throw new Error("Invalid enum value");
    }, [args("body")]);
    expect(content(results(events)[0])).toMatchObject({
      status: "failed",
      error: "Invalid A2UI components: Invalid enum value",
    });
    expect(painted(events)).toBe(false);
  });

  it("is not called when the built-in validation already fails", async () => {
    const validate = vi.fn(() => "never");
    const events = await run(validate, [
      JSON.stringify({
        surfaceId: "s",
        components: [{ id: "root", type: "Text" }],
      }),
    ]);
    expect(validate).not.toHaveBeenCalled();
    expect(content(results(events)[0])).toMatchObject({
      status: "failed",
      errors: [expect.objectContaining({ code: "missing_component_type" })],
    });
  });

  it("sees the call at paint time and again with its data", async () => {
    const validate = vi.fn(() => undefined);
    await run(validate, [args("body")]);
    const call = {
      surfaceId: "greeting",
      catalogId: expect.any(String),
      protocolVersion: "v0.9",
      components: JSON.parse(args("body")).components,
    };
    // Paint-time check first, then the terminal check(s) with the data model.
    expect(validate.mock.calls[0]).toEqual([call]);
    expect(validate.mock.calls.at(-1)).toEqual([
      { ...call, data: { name: "Ada" } },
    ]);
  });

  it("passes the same resolved catalog id at paint time and at the end", async () => {
    const validate = vi.fn((_: A2UIValidateInput) => undefined);
    await run(validate, [args("body")]);
    const catalogIds = validate.mock.calls.map(([input]) => input.catalogId);
    expect(catalogIds.length).toBeGreaterThan(1);
    expect(new Set(catalogIds)).toEqual(
      new Set(["https://a2ui.org/specification/v0_9/basic_catalog.json"]),
    );
  });

  it("rejects on the data model, which only the complete call carries", async () => {
    const events = await run(
      ({ data }) => (data?.name === "Ada" ? "name must not be Ada" : null),
      [args("body")],
    );
    expect(content(results(events)[0])).toMatchObject({
      status: "failed",
      error: "Invalid A2UI components: name must not be Ada",
    });
  });

  it("reports a paint-time rejection even when the complete call passes", async () => {
    // Rejects only while `data` is missing, i.e. only at paint time.
    const events = await run(
      ({ data }) => (data === undefined ? "needs data" : null),
      [args("body")],
    );
    expect(content(results(events)[0])).toMatchObject({
      status: "failed",
      code: "a2ui_render_failed",
      error: "Invalid A2UI components: needs data",
      errors: [{ code: "custom_validation_failed", message: "needs data" }],
    });
    expect(painted(events)).toBe(false);
  });

  it("rejects a hook that returns a promise", async () => {
    const events = await run(
      (() =>
        Promise.resolve(null)) as unknown as A2UIMiddlewareConfig["validate"],
      [args("body")],
    );
    expect(content(results(events)[0])).toMatchObject({
      status: "failed",
      error: "Invalid A2UI components: validate must be synchronous",
    });
    expect(painted(events)).toBe(false);
  });

  it("judges each call of a turn on its own, for custom tool names", async () => {
    class TwoCallsAgent extends AbstractAgent {
      run(input: RunAgentInput) {
        return from([
          {
            type: EventType.RUN_STARTED,
            runId: input.runId,
            threadId: input.threadId,
          },
          ...call("bad", args("body1", "first"), "show_card"),
          ...call("good", args("body", "second"), "show_card"),
          {
            type: EventType.RUN_FINISHED,
            runId: input.runId,
            threadId: input.threadId,
          },
        ] as BaseEvent[]);
      }
    }
    const events = await collectEvents(
      new A2UIMiddleware({
        a2uiToolNames: ["show_card"],
        validate: rejectBody1,
      }).run(createRunAgentInput(), new TwoCallsAgent()),
    );
    expect(
      results(events).map((e) => [e.toolCallId, content(e).status]),
    ).toEqual([
      ["bad", "failed"],
      ["good", "rendered"],
    ]);
  });

  it("applies to continuation rounds", async () => {
    const validate = vi.fn(rejectBody1);
    const events = await run(validate, [args("body"), args("body1", "next")]);
    expect(
      results(events).map((e) => [e.toolCallId, content(e).status]),
    ).toEqual([
      ["render-0", "rendered"],
      ["render-1", "failed"],
    ]);
    expect(validate).toHaveBeenCalledWith(
      expect.objectContaining({ surfaceId: "next" }),
    );
  });
});
