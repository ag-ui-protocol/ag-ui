/**
 * The SSE-only parser must not load or call protobuf code. This file mocks
 * `@ag-ui/proto` to throw if anything on the SSE path touches it.
 */
import { describe, expect, it, vi } from "vitest";
import { Subject, firstValueFrom } from "rxjs";
import { EventType } from "@ag-ui/core";
import { HttpEvent, HttpEventType } from "../../run/http-request";

const protoDecode = vi.fn(() => {
  throw new Error("protobuf decode must not run on the SSE-only path");
});

vi.mock("@ag-ui/proto", () => ({
  AGUI_MEDIA_TYPE: "application/vnd.ag-ui.event+proto",
  decode: protoDecode,
  encode: () => {
    throw new Error("protobuf encode must not run on the SSE-only path");
  },
  AGUIUnknownEventTypeError: class AGUIUnknownEventTypeError extends Error {},
}));

vi.mock("../proto", () => ({
  parseProtoStream: () => {
    throw new Error("parseProtoStream must not run on the SSE-only path");
  },
}));

import { sseStreamParser } from "../sse-http";
import { HttpAgent } from "../../agent/http-agent";

const encoder = new TextEncoder();

describe("SSE-only path does not invoke protobuf", () => {
  it("sseStreamParser never calls proto.decode", async () => {
    const source$ = new Subject<HttpEvent>();
    const eventPromise = firstValueFrom(sseStreamParser(source$));

    source$.next({
      type: HttpEventType.HEADERS,
      status: 200,
      headers: new Headers([["content-type", "text/event-stream"]]),
    });
    source$.next({
      type: HttpEventType.DATA,
      data: encoder.encode(
        'data: {"type": "TEXT_MESSAGE_START", "messageId": "1", "role": "assistant"}\n\n',
      ),
    });
    source$.complete();

    await expect(eventPromise).resolves.toMatchObject({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "1",
    });
    expect(protoDecode).not.toHaveBeenCalled();
  });

  it("SSE HttpAgent parses an SSE body without protobuf", async () => {
    const agent = new HttpAgent({
      url: "https://example.test/agent",
      threadId: "t-sse",
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: EventType.RUN_STARTED,
                    threadId: "t-sse",
                    runId: "r-sse",
                  })}\n\n`,
                ),
              );
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: EventType.RUN_FINISHED,
                    threadId: "t-sse",
                    runId: "r-sse",
                  })}\n\n`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });

    await expect(agent.runAgent({ runId: "r-sse" })).resolves.toMatchObject({
      newMessages: [],
    });
    expect(protoDecode).not.toHaveBeenCalled();
  });
});
