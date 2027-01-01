import { BaseEvent } from "@ag-ui/core";
import { Observable } from "rxjs";
import { HttpEvent } from "../run/http-request";
import { parseProtoStream } from "./proto";
import * as proto from "@ag-ui/proto";
import { type DebugLoggerInput } from "@/debug-logger";
import { parseFramedHttpEventStream } from "./http-stream";
import { subscribeSseJsonEvents } from "./sse-http";

/**
 * Transforms HTTP events into BaseEvents using the appropriate format parser based on content type.
 *
 * Default `HttpAgent` behaviour: protobuf when `Content-Type` is
 * `application/vnd.ag-ui.event+proto`, SSE JSON otherwise. Pass
 * `sseStreamParser` (or import `HttpAgent` from `@ag-ui/client/sse`) to skip
 * the protobuf decoder entirely.
 */
export const transformHttpEventStream = (
  source$: Observable<HttpEvent>,
  debugLogger?: DebugLoggerInput,
): Observable<BaseEvent> =>
  parseFramedHttpEventStream(source$, debugLogger, (contentType, buffered$, log, hooks) => {
    log?.lifecycle("HTTP", "Stream format detected:", {
      contentType,
      parser: contentType === proto.AGUI_MEDIA_TYPE ? "protobuf" : "sse",
    });

    // Choose parser based on content type
    if (contentType === proto.AGUI_MEDIA_TYPE) {
      // Use protocol buffer parser
      parseProtoStream(buffered$, log).subscribe({
        next: (event) => hooks.eventSubject.next(event),
        error: (err) => hooks.failStream(err),
        complete: () => hooks.finishStream(),
      });
    } else {
      subscribeSseJsonEvents(buffered$, log, hooks);
    }
  });
