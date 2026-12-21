import { describe, expect, it, vi } from "vitest";
import { Observable, Subject, of } from "rxjs";
import { EventType, type BaseEvent } from "@ag-ui/core";
import { HttpAgent } from "../http";
import { HttpAgent as SseHttpAgent } from "../http-agent";
import { sseStreamParser } from "@/transform/sse-http";
import { type HttpStreamParser } from "@/transform/http-stream";
import { HttpEvent, HttpEventType } from "@/run/http-request";
import { runHttpRequest } from "@/run/http-request";

vi.mock("@/run/http-request", async () => {
  const actual = await vi.importActual<typeof import("@/run/http-request")>("@/run/http-request");
  return {
    ...actual,
    runHttpRequest: vi.fn(),
  };
});

const encoder = new TextEncoder();

const sseHeaders = (): HttpEvent => ({
  type: HttpEventType.HEADERS,
  status: 200,
  headers: new Headers([["content-type", "text/event-stream"]]),
});

const protoHeaders = (): HttpEvent => ({
  type: HttpEventType.HEADERS,
  status: 200,
  headers: new Headers([["content-type", "application/vnd.ag-ui.event+proto"]]),
});

const sseData = (event: object): HttpEvent => ({
  type: HttpEventType.DATA,
  data: encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
});

const minimalInput = () => ({
  threadId: "t1",
  runId: "r1",
  tools: [],
  context: [],
  forwardedProps: {},
  state: {},
  messages: [],
});

describe("HttpAgent streamParser", () => {
  it("uses a custom streamParser instead of auto-detect", () => {
    const customEvent: BaseEvent = {
      type: EventType.CUSTOM,
      name: "from-parser",
      value: 1,
    };
    const streamParser: HttpStreamParser = vi.fn(() => of(customEvent) as Observable<BaseEvent>);
    const httpEvents = of(sseHeaders());
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(httpEvents);

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      streamParser,
    });

    const seen: BaseEvent[] = [];
    agent.run(minimalInput()).subscribe((event) => seen.push(event));

    expect(streamParser).toHaveBeenCalledWith(httpEvents, undefined);
    expect(seen).toEqual([customEvent]);
  });

  it("keeps auto-detect when streamParser is omitted", () => {
    const source$ = new Subject<HttpEvent>();
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(source$);

    const agent = new HttpAgent({ url: "https://example.test/agent" });
    const seen: BaseEvent[] = [];
    agent.run(minimalInput()).subscribe((event) => seen.push(event));

    source$.next(sseHeaders());
    source$.next(
      sseData({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "1",
        role: "assistant",
      }),
    );

    expect(seen).toEqual([
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "1",
        role: "assistant",
      },
    ]);
  });

  it("SSE HttpAgent uses sseStreamParser even when Content-Type is protobuf", () => {
    const source$ = new Subject<HttpEvent>();
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(source$);

    const agent = new SseHttpAgent({ url: "https://example.test/agent" });
    expect(agent.streamParser).toBeUndefined();

    const seen: BaseEvent[] = [];
    let errored: unknown;
    agent.run(minimalInput()).subscribe({
      next: (event) => seen.push(event),
      error: (err) => {
        errored = err;
      },
    });

    source$.next(protoHeaders());
    source$.next(
      sseData({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "1",
        delta: "hello",
      }),
    );

    expect(errored).toBeUndefined();
    expect(seen).toEqual([
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "1",
        delta: "hello",
      },
    ]);
  });

  it("main HttpAgent with sseStreamParser skips protobuf auto-detect", () => {
    const source$ = new Subject<HttpEvent>();
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(source$);

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      streamParser: sseStreamParser,
    });

    const seen: BaseEvent[] = [];
    agent.run(minimalInput()).subscribe((event) => seen.push(event));

    source$.next(protoHeaders());
    source$.next(
      sseData({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "1",
        delta: "via-sse",
      }),
    );

    expect(seen).toEqual([
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "1",
        delta: "via-sse",
      },
    ]);
  });

  it("clone copies streamParser", () => {
    const streamParser: HttpStreamParser = (source$) => source$ as never;
    const agent = new HttpAgent({
      url: "https://example.test/agent",
      streamParser,
    });
    const cloned = agent.clone();
    expect(cloned.streamParser).toBe(streamParser);
    expect(cloned).toBeInstanceOf(HttpAgent);
  });
});
