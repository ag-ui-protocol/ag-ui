import { describe, expect, it } from "vitest";
import { Subject, firstValueFrom } from "rxjs";
import { take } from "rxjs/operators";
import { EventType } from "@ag-ui/core";
import { HttpEvent, HttpEventType } from "../../run/http-request";
import { sseStreamParser } from "../sse-http";
import { MAX_BUFFER_SIZE } from "../sse";

const encoder = new TextEncoder();

const headers = (contentType = "text/event-stream"): HttpEvent => ({
  type: HttpEventType.HEADERS,
  status: 200,
  headers: new Headers([["content-type", contentType]]),
});

const data = (text: string): HttpEvent => ({
  type: HttpEventType.DATA,
  data: encoder.encode(text),
});

const sseFrame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;

describe("sseStreamParser", () => {
  it("parses SSE JSON events without waiting on protobuf content types", async () => {
    const source$ = new Subject<HttpEvent>();
    const event$ = sseStreamParser(source$);
    const firstEventPromise = firstValueFrom(event$.pipe(take(1)));

    source$.next(headers("application/vnd.ag-ui.event+proto"));
    source$.next(
      data(
        sseFrame({
          type: EventType.TEXT_MESSAGE_START,
          messageId: "1",
          role: "assistant",
        }),
      ),
    );

    await expect(firstEventPromise).resolves.toEqual({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "1",
      role: "assistant",
    });
  });

  it("emits error on invalid JSON", async () => {
    const source$ = new Subject<HttpEvent>();
    const event$ = sseStreamParser(source$);
    const errorPromise = firstValueFrom(event$).catch((err: unknown) => err);

    source$.next(headers());
    source$.next(data('data: {"type": "TEXT_MESSAGE_START", "messageId": "1"\n\n'));

    const error = await errorPromise;
    expect(error).toBeInstanceOf(SyntaxError);
  });

  it("errors when DATA arrives before HEADERS", async () => {
    const source$ = new Subject<HttpEvent>();
    const event$ = sseStreamParser(source$);
    const errorPromise = firstValueFrom(event$).catch((err: unknown) => err);

    source$.next(data(sseFrame({ type: EventType.TEXT_MESSAGE_START, messageId: "1" })));

    const error = await errorPromise;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("No headers event received before data events");
  });

  it("errors when the frame is not a JSON object", async () => {
    const source$ = new Subject<HttpEvent>();
    const event$ = sseStreamParser(source$);
    const errorPromise = firstValueFrom(event$).catch((err: unknown) => err);

    source$.next(headers());
    source$.next(data("data: null\n\n"));

    const error = await errorPromise;
    expect((error as Error).message).toContain("not a JSON object");
  });

  it("errors when the frame carries no event type", async () => {
    const source$ = new Subject<HttpEvent>();
    const event$ = sseStreamParser(source$);
    const errorPromise = firstValueFrom(event$).catch((err: unknown) => err);

    source$.next(headers());
    source$.next(data('data: {"delta": "hi"}\n\n'));

    const error = await errorPromise;
    expect((error as Error).message).toContain("no event type");
  });

  it("emits RUN_ERROR and completes on AbortError", async () => {
    const source$ = new Subject<HttpEvent>();
    const received: unknown[] = [];
    let completed = false;
    let errored: unknown;

    sseStreamParser(source$).subscribe({
      next: (event) => received.push(event),
      error: (err) => {
        errored = err;
      },
      complete: () => {
        completed = true;
      },
    });

    source$.next(headers());
    const abortError = { name: "AbortError", message: "Request aborted" } as DOMException;
    source$.error(abortError);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      type: EventType.RUN_ERROR,
      code: "abort",
      rawEvent: abortError,
    });
    expect(completed).toBe(true);
    expect(errored).toBeUndefined();
  });

  it("assembles an SSE event split across chunks", async () => {
    const source$ = new Subject<HttpEvent>();
    const eventPromise = firstValueFrom(sseStreamParser(source$));

    source$.next(headers());
    source$.next(data('data: {"type": "TEXT_MESSAGE'));
    source$.next(data('_START", "messageId": '));
    source$.next(data('"1", "role": "assistant"}\n\n'));
    source$.complete();

    await expect(eventPromise).resolves.toEqual({
      type: EventType.TEXT_MESSAGE_START,
      role: "assistant",
      messageId: "1",
    });
  });

  it("trips the SSE buffer cap on an oversized incomplete frame", () => {
    const source$ = new Subject<HttpEvent>();
    const errors: unknown[] = [];
    sseStreamParser(source$).subscribe({
      error: (err) => errors.push(err),
    });

    source$.next(headers());
    const read = "C".repeat(64 * 1024);
    const reads = Math.ceil(MAX_BUFFER_SIZE / read.length) + 1;
    for (let i = 0; i < reads && errors.length === 0; i++) {
      source$.next(data(read));
    }

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("SSE buffer size exceeded maximum limit");
  });
});
