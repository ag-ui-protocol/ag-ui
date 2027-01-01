import { HttpAgent as SseHttpAgent } from "./http-agent";
import { transformHttpEventStream } from "@/transform/http";
import { type HttpStreamParser } from "@/transform/http-stream";

/**
 * Default HTTP agent: auto-detects SSE vs protobuf from `Content-Type`.
 *
 * Pass `streamParser: sseStreamParser`, or import `HttpAgent` from
 * `@ag-ui/client/sse`, to skip the protobuf decoder.
 */
export class HttpAgent extends SseHttpAgent {
  protected defaultStreamParser(): HttpStreamParser {
    return transformHttpEventStream;
  }

  // The inherited signature names the SSE base class, which is not assignable
  // to this one.
  public clone(): HttpAgent {
    return super.clone() as HttpAgent;
  }
}
