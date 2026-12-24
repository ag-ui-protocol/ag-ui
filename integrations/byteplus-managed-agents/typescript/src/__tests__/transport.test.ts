import { describe, expect, it, vi } from "vitest";
import { BytePlusRestTransport, ProviderHttpError } from "../transport";
import { recoverHistory } from "../history";
import type { SessionRecord } from "../types";
import { AdapterError } from "../validation";

const signal = () => new AbortController().signal;
const frameLimit = 1024 * 1024;
const frame = (id: string, text: string) =>
  `data: ${JSON.stringify({ type: "agent.message", id, content: [{ type: "text", text }] })}\n\n`;

async function openStream(chunks: Uint8Array[]) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(": ready\n\n"));
      for (const chunk of chunks) controller.enqueue(chunk);
    },
  });
  const transport = new BytePlusRestTransport({
    apiKey: "test-key",
    fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  const stream = await transport.openEvents("sesn-test", { signal: signal() });
  await stream.ready;
  return stream;
}

describe("BytePlus REST/SSE transport", () => {
  it("handles fragmented UTF-8, CRLF and the readiness comment independently of data frames", async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(': ready\r\n\r\ndata: {"type":"agent.message","id":"event-1","content":[{"type":"text","text":"caf\u00e9"}]}\r\n\r\n');
    const multibyte = bytes.indexOf(0xc3);
    expect(multibyte).toBeGreaterThan(0);
    expect(bytes[multibyte + 1]).toBe(0xa9);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let start = 0;
        for (const end of [8, multibyte + 1, bytes.length - 1, bytes.length]) {
          controller.enqueue(bytes.slice(start, end));
          start = end;
        }
      },
    });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: fetcher });
    const stream = await transport.openEvents("sesn-test", { signal: signal() });
    await stream.ready;
    const event = await stream.events[Symbol.asyncIterator]().next();
    expect(event.value?.id).toBe("event-1");
    expect(event.value?.content).toEqual([{ type: "text", text: "caf\u00e9" }]);
    await stream.close();
  });

  it.each(["complete", "incomplete"])("accepts a coalesced read over 1 MiB with individually bounded %s frames", async (ending) => {
    const first = frame("first", "a".repeat(600 * 1024));
    const second = frame("second", "b".repeat(600 * 1024));
    const bytes = new TextEncoder().encode(first + second);
    const split = ending === "complete" ? bytes.length : bytes.length - 10;
    const stream = await openStream([bytes.slice(0, split), bytes.slice(split)]);
    try {
      const events = stream.events[Symbol.asyncIterator]();
      expect((await events.next()).value?.id).toBe("first");
      expect((await events.next()).value?.id).toBe("second");
    } finally {
      await stream.close();
    }
  });

  it("assembles a large UTF-8 line fragmented into small reads without losing following frames", async () => {
    const content = "\u00e9".repeat(256 * 1024);
    const bytes = new TextEncoder().encode(
      (frame("fragmented", content) + frame("following", "ok")).replaceAll("\n", "\r\n"),
    );
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 64) {
      chunks.push(bytes.subarray(offset, offset + 64));
    }
    const stream = await openStream(chunks);
    try {
      const events = stream.events[Symbol.asyncIterator]();
      expect((await events.next()).value).toMatchObject({
        id: "fragmented", content: [{ type: "text", text: content }],
      });
      expect((await events.next()).value?.id).toBe("following");
    } finally {
      await stream.close();
    }
  });

  it.each([
    { name: "complete ASCII", character: "a", complete: true },
    { name: "incomplete ASCII", character: "a", complete: false },
    { name: "complete UTF-8", character: "\u00e9", complete: true },
    { name: "incomplete UTF-8", character: "\u00e9", complete: false },
  ])("rejects a genuinely oversized $name frame", async ({ character, complete }) => {
    const source = frame("oversized", character.repeat(frameLimit / Buffer.byteLength(character)));
    const bytes = new TextEncoder().encode(complete ? source : source.slice(0, -2));
    const chunks = complete ? [bytes] : [bytes.slice(0, frameLimit), bytes.slice(frameLimit)];
    const stream = await openStream(chunks);
    try {
      await expect(stream.events[Symbol.asyncIterator]().next()).rejects.toThrow("STREAM_FRAME_LIMIT");
    } finally {
      await stream.close();
    }
  });

  it.each(["\n", "\r\n", "\r"])("accepts a frame exactly at the byte limit with %j delimiters", async (ending) => {
    const overhead = Buffer.byteLength(frame("boundary", "").replaceAll("\n", ending));
    const bytes = new TextEncoder().encode(frame("boundary", "a".repeat(frameLimit - overhead)).replaceAll("\n", ending));
    const stream = await openStream([
      bytes.slice(0, -1), bytes.slice(-1), new TextEncoder().encode(": keepalive\n\n"),
    ]);
    try {
      expect((await stream.events[Symbol.asyncIterator]().next()).value?.id).toBe("boundary");
    } finally {
      await stream.close();
    }
  });

  it("counts an incomplete UTF-8 code point toward the unfinished frame limit", async () => {
    const stream = await openStream([
      new TextEncoder().encode(`: ${"a".repeat(frameLimit - 2)}`),
      new Uint8Array([0xc3]),
    ]);
    try {
      await expect(stream.events[Symbol.asyncIterator]().next()).rejects.toThrow("STREAM_FRAME_LIMIT");
    } finally {
      await stream.close();
    }
  });

  it("counts all lines in a frame and resets the byte limit at a blank line", async () => {
    const comment = `: ${"x".repeat(frameLimit - 4)}\n\n`;
    const bounded = await openStream([new TextEncoder().encode(comment + frame("bounded", "ok"))]);
    try {
      expect((await bounded.events[Symbol.asyncIterator]().next()).value?.id).toBe("bounded");
    } finally {
      await bounded.close();
    }
    const oversized = await openStream([
      new TextEncoder().encode(comment.slice(0, -1)), new TextEncoder().encode(frame("oversized", "ok")),
    ]);
    try {
      await expect(oversized.events[Symbol.asyncIterator]().next()).rejects.toThrow("STREAM_FRAME_LIMIT");
    } finally {
      await oversized.close();
    }
  });

  it.each([
    { created_at: 1 }, { created_at: null }, { created_at: [] }, { created_at: {} },
  ])("rejects created_at=$created_at before consuming history or advancing its checkpoint", async ({ created_at }) => {
    const transport = new BytePlusRestTransport({
      apiKey: "test-key",
      fetch: async () => new Response(JSON.stringify({
        data: [{ type: "agent.message", id: "invalid", created_at }],
      })),
    });
    const record: SessionRecord = {
      sessionId: "sesn-test", configurationFingerprint: "test", revision: 0,
      messages: [], state: {}, seenEventIds: [], messageLedger: {}, pendingActions: {},
      active: false, childThreads: {}, recoveryCheckpoint: "2026-12-08T00:00:00Z",
    };
    const consume = vi.fn(async () => {});
    await expect(recoverHistory(transport, record, signal(), consume)).rejects.toThrow("INVALID_PROVIDER_PAYLOAD");
    expect(consume).not.toHaveBeenCalled();
    expect(record.recoveryCheckpoint).toBe("2026-12-08T00:00:00Z");
  });

  it("accepts absent or string created_at without advancing a checkpoint for an invalid date", async () => {
    const data = [
      { type: "agent.message", id: "absent" },
      { type: "agent.message", id: "dated", created_at: "2026-12-09T00:00:00Z" },
      { type: "agent.message", id: "invalid-date", created_at: "not-a-date" },
    ];
    const transport = new BytePlusRestTransport({
      apiKey: "test-key", fetch: async () => new Response(JSON.stringify({ data })),
    });
    const record: SessionRecord = {
      sessionId: "sesn-test", configurationFingerprint: "test", revision: 0,
      messages: [], state: {}, seenEventIds: [], messageLedger: {}, pendingActions: {},
      active: false, childThreads: {},
    };
    const consume = vi.fn(async () => {});
    await recoverHistory(transport, record, signal(), consume);
    expect(consume).toHaveBeenCalledTimes(3);
    expect(record.recoveryCheckpoint).toBe("2026-12-09T00:00:00Z");
  });

  it("rejects invalid created_at in acceptance receipts and SSE events", async () => {
    const event = { type: "user.message", id: "invalid", created_at: 1 };
    const transport = new BytePlusRestTransport({
      apiKey: "test-key", fetch: async () => new Response(JSON.stringify({ data: [event] })),
    });
    await expect(transport.sendEvents("sesn-test", [{ type: "user.message" }], signal()))
      .rejects.toThrow("INVALID_PROVIDER_PAYLOAD");
    const stream = await openStream([new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)]);
    try {
      await expect(stream.events[Symbol.asyncIterator]().next()).rejects.toThrow("INVALID_PROVIDER_PAYLOAD");
    } finally {
      await stream.close();
    }
  });

  it("does not retry failed writes or expose provider response bodies", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response("private upstream detail", { status: 500 }));
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: fetcher });
    await expect(transport.sendEvents("sesn-test", [{ type: "user.message" }], signal())).rejects.toEqual(new ProviderHttpError(500));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("fails when the stream never becomes ready", async () => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    const transport = new BytePlusRestTransport({
      apiKey: "test-key", readyTimeoutMs: 10,
      fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    const stream = await transport.openEvents("sesn-test", { signal: signal() });
    await expect(stream.ready).rejects.toEqual(new AdapterError("STREAM_READY_TIMEOUT"));
    await stream.close();
  });

  it("rejects non-SSE responses, unsafe endpoints and invalid session IDs", async () => {
    expect(() => new BytePlusRestTransport({ apiKey: "test-key", baseUrl: "http://external.example" })).toThrow("INSECURE_BASE_URL");
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: async () => new Response("{}") });
    await expect(transport.openEvents("sesn-test", { signal: signal() })).rejects.toThrow("INVALID_STREAM_RESPONSE");
    await expect(transport.getSession("../another-session", signal())).rejects.toThrow("INVALID_IDENTIFIER");
  });

  it("verifies accepted event counts before treating a write as delivered", async () => {
    const transport = new BytePlusRestTransport({
      apiKey: "test-key", fetch: async () => new Response(JSON.stringify({ data: [] })),
    });
    await expect(transport.sendEvents("sesn-test", [{ type: "user.message" }], signal())).rejects.toThrow("INVALID_ACCEPTANCE_RECEIPT");
  });

  it("rejects multi-event writes before contacting the single-event native endpoint", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: fetcher });
    await expect(transport.sendEvents("sesn-test", [
      { type: "user.message" }, { type: "user.message" },
    ], signal())).rejects.toThrow("INVALID_EVENT_BATCH");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
