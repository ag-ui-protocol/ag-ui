import { BaseEvent, EventType } from "@ag-ui/core";
import { Observable } from "rxjs";
import { HttpEvent } from "../run/http-request";
import { type DebugLogger, type DebugLoggerInput } from "@/debug-logger";
import {
  type HttpStreamParser,
  type HttpStreamParserHooks,
  parseFramedHttpEventStream,
} from "./http-stream";
import { parseSSEStream } from "./sse";

const SSE_MEDIA_TYPE = "text/event-stream";

function mediaTypeOf(contentType: string | null): string | null {
  if (!contentType) return null;
  return contentType.split(";")[0].trim().toLowerCase();
}

/**
 * Protobuf (and other binary AG-UI) responses cannot be read as SSE. Detect
 * them from Content-Type so the parser errors instead of completing with no
 * events when the body has no `data:` frames.
 */
function isIncompatibleSseContentType(contentType: string | null): boolean {
  const mediaType = mediaTypeOf(contentType);
  if (!mediaType || mediaType === SSE_MEDIA_TYPE) return false;
  return (
    mediaType.includes("+proto") ||
    mediaType.includes("protobuf") ||
    mediaType === "application/vnd.ag-ui.event-stream"
  );
}

function incompatibleSseContentTypeError(contentType: string | null): Error {
  return new Error(
    `SSE parser cannot decode Content-Type "${contentType ?? ""}". Expected ${SSE_MEDIA_TYPE}.`,
  );
}

/**
 * Subscribe to SSE JSON frames and forward objects that carry a string `type`
 * as BaseEvents. Shared by the auto-detect HTTP transform and the SSE-only
 * parser so validation and abort handling stay in one place.
 */
export const subscribeSseJsonEvents = (
  buffered$: Observable<HttpEvent>,
  log: DebugLogger | undefined,
  hooks: HttpStreamParserHooks,
): void => {
  parseSSEStream(buffered$, log).subscribe({
    next: (json) => {
      // No schema enforcement here: validation runs AFTER the
      // middleware chain (the enforcement stage in the agent
      // pipeline), so a translator for a deprecated or unrecognised
      // event stays reachable. The transport only requires the one
      // thing nothing downstream can work without: a string type.
      // `null`, a number, a string and an array are all valid JSON
      // documents, and `JSON.parse` hands them on as readily as an
      // object. Reading `.type` off `null` throws inside this `next`
      // handler, where the throw is reported to the host rather than
      // to `eventSubject.error` — the run would then RESOLVE, claiming
      // success for a stream nobody read. So the shape is checked
      // before anything is read off it.
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        const err = new Error("Invalid event: the frame is not a JSON object.");
        log?.event("HTTP", "Event invalid:", { json, error: String(err) });
        hooks.failStream(err);
        return;
      }
      const record = json as { type?: unknown };
      if (typeof record.type !== "string" || record.type.length === 0) {
        const err = new Error("Invalid event: the frame carries no event type.");
        log?.event("HTTP", "Event invalid:", { json, error: String(err) });
        hooks.failStream(err);
        return;
      }
      log?.event("HTTP", "Event received:", json, { type: record.type });
      hooks.eventSubject.next(json as BaseEvent);
    },
    error: (err) => {
      if ((err as DOMException)?.name === "AbortError") {
        hooks.eventSubject.next({
          type: EventType.RUN_ERROR,
          message: (err as DOMException).message || "Request aborted",
          code: "abort",
          rawEvent: err,
        });
        hooks.finishStream();
        return;
      }
      return hooks.failStream(err);
    },
    complete: () => hooks.finishStream(),
  });
};

/**
 * SSE-only HTTP stream parser. Does not import `@ag-ui/proto` or
 * `@ag-ui/encoder`, so bundlers can drop the protobuf decoder when this is
 * the only parser on the graph (see `@ag-ui/client/sse`).
 */
export const sseStreamParser: HttpStreamParser = (
  source$: Observable<HttpEvent>,
  debugLogger?: DebugLoggerInput,
) =>
  parseFramedHttpEventStream(source$, debugLogger, (contentType, buffered$, log, hooks) => {
    if (isIncompatibleSseContentType(contentType)) {
      const err = incompatibleSseContentTypeError(contentType);
      log?.lifecycle("HTTP", "Stream format rejected:", {
        contentType,
        parser: "sse",
        error: String(err),
      });
      hooks.failStream(err);
      return;
    }
    log?.lifecycle("HTTP", "Stream format detected:", {
      contentType,
      parser: "sse",
    });
    subscribeSseJsonEvents(buffered$, log, hooks);
  });
