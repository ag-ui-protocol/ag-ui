/**
 * Parser selection is keyed off the response Content-Type. HTTP media types
 * are case-insensitive, and a recipient has to ignore parameters it does not
 * recognise, so `application/vnd.ag-ui.event+proto; charset=utf-8` and
 * `Application/VND.ag-ui.event+proto` are the protobuf binding just as much as
 * the bare type. Matching the header with `===` sends those bodies through the
 * SSE reader, which finds no `data:` frames and completes the run with no
 * events at all.
 */
import { describe, expect, it, vi } from "vitest";
import { Subject } from "rxjs";
import { EventType } from "@ag-ui/core";
import * as proto from "@ag-ui/proto";
import * as encoder from "@ag-ui/encoder";
import { transformHttpEventStream } from "../http";
import { HttpEvent, HttpEventType } from "../../run/http-request";

vi.unmock("@ag-ui/proto");

const eventEncoder = new encoder.EventEncoder({ accept: proto.AGUI_MEDIA_TYPE });

const STARTED = {
  type: EventType.RUN_STARTED,
  threadId: "t-content-type",
  runId: "r-content-type",
} as const;

function decodeWithContentType(contentType: string) {
  const chunk$ = new Subject<HttpEvent>();
  const received: string[] = [];
  const errors: unknown[] = [];
  let completed = false;

  transformHttpEventStream(chunk$).subscribe({
    next: (event) => received.push(String(event.type)),
    error: (err) => errors.push(err),
    complete: () => {
      completed = true;
    },
  });

  chunk$.next({
    type: HttpEventType.HEADERS,
    status: 200,
    headers: new Headers([["content-type", contentType]]),
  });
  chunk$.next({
    type: HttpEventType.DATA,
    data: eventEncoder.encodeBinary(STARTED),
  });
  chunk$.complete();

  return { received, errors, completed };
}

describe("protobuf parser selection from Content-Type", () => {
  it("decodes a protobuf body when Content-Type carries parameters", () => {
    const result = decodeWithContentType(`${proto.AGUI_MEDIA_TYPE}; charset=utf-8`);

    expect(result.errors).toHaveLength(0);
    expect(result.received).toEqual([EventType.RUN_STARTED]);
    expect(result.completed).toBe(true);
  });

  it("decodes a protobuf body when Content-Type differs only by case", () => {
    const result = decodeWithContentType("Application/VND.ag-ui.event+proto");

    expect(result.errors).toHaveLength(0);
    expect(result.received).toEqual([EventType.RUN_STARTED]);
    expect(result.completed).toBe(true);
  });

  it("still selects protobuf for the bare media type", () => {
    const result = decodeWithContentType(proto.AGUI_MEDIA_TYPE);

    expect(result.errors).toHaveLength(0);
    expect(result.received).toEqual([EventType.RUN_STARTED]);
    expect(result.completed).toBe(true);
  });
});
