import type { ManagedAgentsTransport, NativeEvent, NativeEventPage, NativeSession, NativeStream } from "./types";
import { AdapterError, identifier, nativeEvent, object, text } from "./validation";

export const BYTEPLUS_BASE_URL = "https://ark.ap-southeast.bytepluses.com/api/v3";

export interface RestTransportConfig {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  requestTimeoutMs?: number;
  readyTimeoutMs?: number;
  maxResponseBytes?: number;
  maxStreamBufferBytes?: number;
}

export class ProviderHttpError extends AdapterError {
  constructor(public readonly status: number) {
    super(`PROVIDER_HTTP_${status}`);
  }
}

/** A bounded queue prevents stream-first backfill from accumulating unlimited data. */
export class EventQueue implements AsyncIterable<NativeEvent> {
  private items: { event: NativeEvent; bytes: number }[] = [];
  private bytes = 0;
  private ended = false;
  private failure?: unknown;
  private wake?: () => void;

  constructor(private readonly maxBytes = 8 * 1024 * 1024) {}

  push(event: NativeEvent) {
    if (this.ended) return;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.bytes + bytes > this.maxBytes) throw new AdapterError("STREAM_BUFFER_LIMIT");
    this.items.push({ event, bytes });
    this.bytes += bytes;
    this.wake?.();
  }

  end(error?: unknown) {
    this.ended = true;
    this.failure = error;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      const item = this.items.shift();
      if (item) {
        this.bytes -= item.bytes;
        yield item.event;
      } else if (this.ended) {
        if (this.failure) throw this.failure;
        return;
      } else {
        await new Promise<void>((resolve) => { this.wake = resolve; });
        this.wake = undefined;
      }
    }
  }
}

/** Direct Session REST/SSE transport. No SDK dependency and no retries of writes. */
export class BytePlusRestTransport implements ManagedAgentsTransport {
  private readonly key: string;
  private readonly base: string;
  private readonly fetcher: typeof globalThis.fetch;

  constructor(private readonly config: RestTransportConfig = {}) {
    this.key = config.apiKey ?? process.env.ARK_API_KEY ?? "";
    if (!this.key) throw new AdapterError("MISSING_API_KEY");
    this.base = (config.baseUrl ?? BYTEPLUS_BASE_URL).replace(/\/$/, "");
    const url = new URL(this.base);
    if (url.username || url.password || url.search || url.hash) throw new AdapterError("INVALID_BASE_URL");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
      throw new AdapterError("INSECURE_BASE_URL");
    }
    this.fetcher = config.fetch ?? globalThis.fetch;
  }

  private headers(accept = "application/json") {
    return { Authorization: `Bearer ${this.key}`, Accept: accept, "Content-Type": "application/json" };
  }

  private async request(path: string, signal: AbortSignal, body?: unknown): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(this.config.requestTimeoutMs ?? 30_000);
    const response = await this.fetcher(`${this.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, timeout]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderHttpError(response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new AdapterError("EMPTY_PROVIDER_RESPONSE");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > (this.config.maxResponseBytes ?? 16 * 1024 * 1024)) {
          throw new AdapterError("PROVIDER_RESPONSE_LIMIT");
        }
        chunks.push(chunk.value);
      }
      return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } finally {
      await reader.cancel();
    }
  }

  async createSession(body: Record<string, unknown>, signal: AbortSignal): Promise<NativeSession> {
    const result = await this.request("/sessions", signal, body);
    identifier(text(result.id));
    return result as NativeSession;
  }

  async getSession(sessionId: string, signal: AbortSignal): Promise<NativeSession> {
    const result = await this.request(`/sessions/${identifier(sessionId)}`, signal);
    if (result.id !== sessionId) throw new AdapterError("SESSION_ID_MISMATCH");
    return result as NativeSession;
  }

  async sendEvents(sessionId: string, events: NativeEvent[], signal: AbortSignal): Promise<NativeEvent[]> {
    if (events.length !== 1 || Buffer.byteLength(JSON.stringify({ events })) > 10 * 1024 * 1024) {
      throw new AdapterError("INVALID_EVENT_BATCH");
    }
    const result = await this.request(`/sessions/${identifier(sessionId)}/events`, signal, { events });
    if (!Array.isArray(result.data) || result.data.length !== events.length) {
      throw new AdapterError("INVALID_ACCEPTANCE_RECEIPT");
    }
    return result.data.map(nativeEvent);
  }

  async listEvents(sessionId: string, options: {
    signal: AbortSignal; page?: string; createdAtGte?: string; threadId?: string;
  }): Promise<NativeEventPage> {
    const query = new URLSearchParams({ order: "asc", limit: "200" });
    if (options.page) query.set("page", options.page);
    if (options.createdAtGte) query.set("created_at[gte]", options.createdAtGte);
    const scope = options.threadId ? `/threads/${identifier(options.threadId)}` : "";
    const result = await this.request(`/sessions/${identifier(sessionId)}${scope}/events?${query}`, options.signal);
    if (!Array.isArray(result.data)) throw new AdapterError("INVALID_PROVIDER_PAYLOAD");
    if (result.next_page !== undefined) text(result.next_page);
    return { data: result.data.map(nativeEvent), next_page: result.next_page as string | undefined };
  }

  async openEvents(sessionId: string, options: {
    signal: AbortSignal; eventDeltas?: string[]; threadId?: string;
  }): Promise<NativeStream> {
    const controller = new AbortController();
    const signal = AbortSignal.any([options.signal, controller.signal]);
    const headerTimer = setTimeout(() => controller.abort(new AdapterError("STREAM_READY_TIMEOUT")),
      this.config.readyTimeoutMs ?? 30_000);
    const query = new URLSearchParams();
    if (options.eventDeltas?.length) query.set("event_deltas", options.eventDeltas.join(","));
    const scope = options.threadId ? `/threads/${identifier(options.threadId)}/stream` : "/events/stream";
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}/sessions/${identifier(sessionId)}${scope}?${query}`, {
        headers: this.headers("text/event-stream"), signal, redirect: "error",
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      clearTimeout(headerTimer);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderHttpError(response.status);
    }
    if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
      await response.body?.cancel();
      throw new AdapterError("INVALID_STREAM_RESPONSE");
    }
    const reader = response.body.getReader();
    const queue = new EventQueue(this.config.maxStreamBufferBytes);
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    let isReady = false;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // The caller may still be awaiting response headers when the body reader fails.
    void ready.catch(() => {});
    const timer = setTimeout(() => {
      const error = new AdapterError("STREAM_READY_TIMEOUT");
      rejectReady(error);
      queue.end(error);
      controller.abort();
    }, this.config.readyTimeoutMs ?? 30_000);
    const pump = async () => {
      const decoder = new TextDecoder();
      const frameLimit = 1024 * 1024;
      let buffer = Buffer.alloc(1024);
      let length = 0;
      let pendingCR = false;
      let frameBytes = 0;
      let data: string[] = [];
      const line = (value: string) => {
        if (value.startsWith(":") && value.slice(1).trim() === "ready") {
          isReady = true;
          clearTimeout(timer);
          resolveReady();
        } else if (value.startsWith("data:")) {
          data.push(value.slice(5).replace(/^ /, ""));
        } else if (value === "" && data.length) {
          const payload = data.join("\n");
          data = [];
          queue.push(nativeEvent(JSON.parse(payload)));
        }
      };
      const append = (bytes: Uint8Array) => {
        frameBytes += bytes.byteLength;
        if (frameBytes > frameLimit) throw new AdapterError("STREAM_FRAME_LIMIT");
        if (length + bytes.byteLength > buffer.length) {
          const grown = Buffer.alloc(Math.min(frameLimit, Math.max(length + bytes.byteLength, buffer.length * 2)));
          grown.set(buffer.subarray(0, length));
          buffer = grown;
        }
        buffer.set(bytes, length);
        length += bytes.byteLength;
      };
      const finishLine = (width: number) => {
        // Include delimiters when decoding so an incomplete UTF-8 sequence cannot
        // carry into the next line. Wire-byte bounds include every field/comment.
        const value = decoder.decode(buffer.subarray(0, length), { stream: true });
        line(value.slice(0, -width));
        if (length === width) frameBytes = 0;
        length = 0;
      };
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) throw new AdapterError("STREAM_DISCONNECTED");
          const bytes = chunk.value;
          if (!bytes.length) continue;
          let start = 0;
          if (pendingCR) {
            if (bytes[0] === 10) {
              append(bytes.subarray(0, 1));
              start = 1;
            }
            finishLine(start ? 2 : 1);
            pendingCR = false;
          }
          // Scan only new bytes; partial lines use amortized growth, not repeated
          // prefix copies. A trailing CR waits for the next read's optional LF.
          for (let position = start; position < bytes.length; position++) {
            if (bytes[position] !== 13 && bytes[position] !== 10) continue;
            if (bytes[position] === 13 && position === bytes.length - 1) {
              pendingCR = true;
              break;
            }
            const width = bytes[position] === 13 && bytes[position + 1] === 10 ? 2 : 1;
            append(bytes.subarray(start, position + width));
            finishLine(width);
            start = position + width;
            position += width - 1;
          }
          append(bytes.subarray(start));
        }
      } catch (error) {
        const failure = error instanceof TypeError && !signal.aborted ? new AdapterError("STREAM_DISCONNECTED") : error;
        if (!isReady) rejectReady(failure);
        queue.end(failure);
      } finally {
        clearTimeout(timer);
        await reader.cancel().catch(() => {});
      }
    };
    const pumping = pump();
    return {
      ready,
      events: queue,
      close: async () => { controller.abort(); await reader.cancel().catch(() => {}); await pumping; },
    };
  }
}
