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

  it("SSE HttpAgent errors when Content-Type is protobuf", async () => {
    const source$ = new Subject<HttpEvent>();
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(source$);

    const agent = new SseHttpAgent({ url: "https://example.test/agent" });
    expect(agent.streamParser).toBeUndefined();

    const errorPromise = new Promise<unknown>((resolve) => {
      agent.run(minimalInput()).subscribe({
        next: () => resolve(new Error("SSE HttpAgent emitted an event for a protobuf response")),
        error: (err) => resolve(err),
      });
    });

    source$.next(protoHeaders());
    source$.complete();

    const error = await errorPromise;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("application/vnd.ag-ui.event+proto");
  });

  it("main HttpAgent with sseStreamParser errors on protobuf Content-Type", async () => {
    const source$ = new Subject<HttpEvent>();
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(source$);

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      streamParser: sseStreamParser,
    });

    const errorPromise = new Promise<unknown>((resolve) => {
      agent.run(minimalInput()).subscribe({
        next: () => resolve(new Error("sseStreamParser emitted an event for a protobuf response")),
        error: (err) => resolve(err),
      });
    });

    source$.next(protoHeaders());
    source$.complete();

    const error = await errorPromise;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("application/vnd.ag-ui.event+proto");
  });

  it("does not invoke streamParser until the run is subscribed", () => {
    const streamParser: HttpStreamParser = vi.fn(() => of());
    (runHttpRequest as unknown as ReturnType<typeof vi.fn>).mockReturnValue(of(sseHeaders()));

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      streamParser,
    });

    const observable = agent.run(minimalInput());
    expect(streamParser).not.toHaveBeenCalled();
    observable.subscribe();
    expect(streamParser).toHaveBeenCalledTimes(1);
  });

  it("routes a synchronously throwing streamParser through run lifecycle hooks", async () => {
    const setupError = new Error("parser setup");
    const streamParser: HttpStreamParser = () => {
      throw setupError;
    };
    const agent = new HttpAgent({
      url: "https://example.test/agent",
      streamParser,
      fetch: async () => new Response("unused"),
    });
    const onRunFailed = vi.fn();
    const onRunFinalized = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(() => agent.run(minimalInput())).not.toThrow();

      await expect(
        agent.runAgent({ runId: "r-setup" }, { onRunFailed, onRunFinalized }),
      ).rejects.toBe(setupError);

      expect(onRunFailed).toHaveBeenCalledTimes(1);
      expect(onRunFailed.mock.calls[0][0].error).toBe(setupError);
      await vi.waitFor(() => expect(onRunFinalized).toHaveBeenCalledTimes(1));
      await expect(agent.detachActiveRun()).resolves.toBeUndefined();
      expect(consoleError).toHaveBeenCalledWith("Agent execution failed:", setupError);
    } finally {
      consoleError.mockRestore();
    }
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
