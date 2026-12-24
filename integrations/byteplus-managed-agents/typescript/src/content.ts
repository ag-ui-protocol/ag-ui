import type { Message } from "@ag-ui/core";
import type { Json } from "./types";
import { AdapterError, object, text } from "./validation";

export function nativeContent(message: Extract<Message, { role: "user" | "tool" }>): Record<string, unknown>[] {
  if (typeof message.content === "string") {
    return message.content ? [{ type: "text", text: message.content }] : [];
  }
  return message.content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "audio") throw new AdapterError("UNSUPPORTED_AUDIO_INPUT");
    const source = part.source;
    if (source.type === "file") {
      if (source.provider !== "byteplus") throw new AdapterError("UNSUPPORTED_FILE_PROVIDER");
      return { type: part.type, source: { type: "file", file_id: source.value } };
    }
    if (source.type === "url") {
      const url = new URL(source.value);
      if (url.protocol !== "https:") throw new AdapterError("UNSAFE_MEDIA_URL");
      return { type: part.type, source: { type: "url", url: source.value } };
    }
    return {
      type: part.type,
      source: { type: "base64", data: source.value, media_type: source.mimeType },
    };
  });
}

export function contentText(content: unknown): string {
  if (!Array.isArray(content)) throw new AdapterError("INVALID_PROVIDER_PAYLOAD");
  return content.map((value) => {
    const block = object(value);
    return block.type === "text" ? text(block.text) : "";
  }).join("");
}

export const resultContent = (value: Json) => [{ type: "text", text: JSON.stringify(value) }];
