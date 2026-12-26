import { BaseEvent } from "@ag-ui/core";
import { Subject, ReplaySubject, Observable, Subscription } from "rxjs";
import { HttpEvent, HttpEventType } from "../run/http-request";
import { type DebugLogger, type DebugLoggerInput, resolveDebugLogger } from "@/debug-logger";

/**
 * Turns an HTTP event stream (`HEADERS` then `DATA` chunks) into AG-UI events.
 *
 * Used as `HttpAgent.streamParser`. The default `transformHttpEventStream`
 * auto-detects SSE vs protobuf from `Content-Type`; `sseStreamParser` is the
 * SSE-only implementation and does not import `@ag-ui/proto`.
 */
export type HttpStreamParser = (
  source$: Observable<HttpEvent>,
  debugLogger?: DebugLoggerInput,
) => Observable<BaseEvent>;

export interface HttpStreamParserHooks {
  eventSubject: Subject<BaseEvent>;
  failStream: (err: unknown) => void;
  finishStream: () => void;
}

/**
 * Shared HTTP framing for stream parsers: buffer until `HEADERS`, then attach
 * a format parser. One replay event is enough because the parser is attached
 * while `HEADERS` is being handled.
 */
export const parseFramedHttpEventStream = (
  source$: Observable<HttpEvent>,
  debugLogger: DebugLoggerInput | undefined,
  attachParser: (
    contentType: string | null,
    buffered$: Observable<HttpEvent>,
    log: DebugLogger | undefined,
    hooks: HttpStreamParserHooks,
  ) => void,
): Observable<BaseEvent> =>
  new Observable((subscriber) => {
    const log = resolveDebugLogger(debugLogger);
    const eventSubject = new Subject<BaseEvent>();

    // Buffers events until the parser is chosen. One is enough: the parser is
    // attached while the HEADERS event is being handled, so that event is all
    // there is to replay and everything after it is passed through live. Left
    // unbounded, this retained every chunk of the response — the whole download
    // held in memory for the life of the run, on a healthy stream as much as on
    // a failing one.
    const bufferSubject = new ReplaySubject<HttpEvent>(1);

    // Flag to track whether we've set up the parser
    let parserInitialized = false;

    // Erroring the output does not stop the upstream read on its own: the source
    // subscription owns the teardown that cancels the HTTP reader, so without
    // releasing it the transport keeps reading and the replay buffer keeps
    // retaining chunks that nothing will ever consume.
    //
    // The parser can fail synchronously from inside subscribe(), before the
    // handle below exists, so the intent is recorded and acted on as soon as it
    // does.
    let sourceSubscription: Subscription | undefined = undefined;
    let teardownRequested = false;

    const stopReading = () => {
      teardownRequested = true;
      sourceSubscription?.unsubscribe();
    };

    const failStream = (err: unknown) => {
      stopReading();
      eventSubject.error(err);
    };

    const finishStream = () => {
      stopReading();
      eventSubject.complete();
    };

    const hooks: HttpStreamParserHooks = { eventSubject, failStream, finishStream };

    // Attach the output observer before the source starts emitting. A
    // synchronous source such as `of(headers, data)` would otherwise complete
    // the Subject before anyone is listening, and unsubscribing the returned
    // observable would leave the HTTP reader running.
    const outputSubscription = eventSubject.subscribe(subscriber);

    sourceSubscription = source$.subscribe({
      next: (event: HttpEvent) => {
        bufferSubject.next(event);

        if (event.type === HttpEventType.HEADERS && !parserInitialized) {
          parserInitialized = true;
          const contentType = event.headers.get("content-type");
          attachParser(contentType, bufferSubject, log, hooks);
        } else if (!parserInitialized) {
          failStream(new Error("No headers event received before data events"));
        }
      },
      error: (err) => {
        bufferSubject.error(err);
        failStream(err);
      },
      complete: () => {
        bufferSubject.complete();
        // No parser was attached, so nothing else would settle the output.
        if (!parserInitialized) {
          failStream(new Error("No headers event received before the stream completed"));
        }
      },
    });

    // Covers a parser that failed synchronously while subscribe() was still
    // running, when there was no handle to release yet.
    if (teardownRequested) {
      sourceSubscription.unsubscribe();
    }

    return () => {
      outputSubscription.unsubscribe();
      stopReading();
    };
  });
