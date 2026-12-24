import { createHash } from "node:crypto";
import type { Json, NativeEvent } from "./types";

export class AdapterError extends Error {
  constructor(public readonly code: string, message: string = code) {
    super(message);
    this.name = "AdapterError";
  }
}

export async function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }), cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export const object = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new AdapterError("INVALID_PROVIDER_PAYLOAD");
  }
  return value as Record<string, unknown>;
};

export const text = (value: unknown): string => {
  if (typeof value !== "string") throw new AdapterError("INVALID_PROVIDER_PAYLOAD");
  return value;
};

export function json(value: unknown, depth = 0): Json {
  if (depth > 64) throw new AdapterError("PAYLOAD_TOO_DEEP");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => json(item, depth + 1));
  const source = object(value);
  const result: Record<string, Json> = {};
  for (const [key, item] of Object.entries(source)) {
    if (["__proto__", "constructor", "prototype"].includes(key)) {
      throw new AdapterError("UNSAFE_PAYLOAD_KEY");
    }
    result[key] = json(item, depth + 1);
  }
  return result;
}

export function nativeEvent(value: unknown): NativeEvent {
  const item = object(json(value));
  const type = text(item.type);
  if (!type || type.length > 128) throw new AdapterError("INVALID_PROVIDER_PAYLOAD");
  if (item.id !== undefined && (typeof item.id !== "string" || item.id.length > 512)) {
    throw new AdapterError("INVALID_PROVIDER_PAYLOAD");
  }
  if (item.created_at !== undefined) text(item.created_at);
  if (item.session_thread_id !== undefined) text(item.session_thread_id);
  return item as NativeEvent;
}

export function fingerprint(value: unknown): string {
  const canonical = (input: Json): string => {
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    if (input !== null && typeof input === "object") {
      return `{${Object.keys(input).sort().map((key) => `${JSON.stringify(key)}:${canonical(input[key]!)}`).join(",")}}`;
    }
    return JSON.stringify(input);
  };
  return createHash("sha256").update(canonical(json(value))).digest("hex");
}

export const identifier = (id: string): string => {
  if (!/^[a-zA-Z0-9_-]{1,512}$/.test(id)) throw new AdapterError("INVALID_IDENTIFIER");
  return encodeURIComponent(id);
};
