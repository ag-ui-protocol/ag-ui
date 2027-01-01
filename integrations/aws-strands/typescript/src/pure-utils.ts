/**
 * Pure, sandbox-safe utility primitives shared across `@ag-ui/aws-strands` and
 * `@ag-ui/aws-strands/mapping`.
 *
 * This module has zero imports (no Node built-ins, no `@strands-agents/sdk`,
 * no I/O) so bundlers such as Temporal's deterministic workflow bundler can
 * safely include anything exported here.
 */

/**
 * Symbol marking proxy tools created by `createProxyTool`.
 *
 * Uses `Symbol.for` so the mapping layer can recognise and filter proxy tool
 * placeholder results without importing `client-proxy-tool.ts` (which imports
 * `@strands-agents/sdk` at runtime).
 */
export const PROXY_MARKER = Symbol.for("@ag-ui/aws-strands.proxyTool");

/**
 * Key under which the A2UI sub-agent tool yields inner `render_a2ui` stream
 * updates inside a Strands `ToolStreamEvent.data` payload.
 */
export const A2UI_STREAM_KEY = "__a2uiRenderStream";

/** Returns `true` if `tool` was created by `createProxyTool`. */
export function isProxyTool(tool: unknown): boolean {
  return (
    typeof tool === "object" &&
    tool !== null &&
    (tool as Record<symbol, unknown>)[PROXY_MARKER] === true
  );
}

/** Extract plain text from AG-UI message content or Strands content blocks. */
export function flattenContentToText(content: unknown): string {
  if (content === null || content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const typed = item as { type?: string; text?: unknown };
      if (typeof typed.text !== "string") continue;
      // Three shapes carry text: AG-UI `TextInputContent` (`type: "text"`), a
      // Strands `TextBlock` instance (`type: "textBlock"`), and the SDK's
      // SERIALIZED block, which is a bare `{ text }` with no discriminant at
      // all. `_buildStrandsHistory` emits that third form, so omitting it made
      // a replayed turn flatten to nothing.
      if (
        typed.type === undefined ||
        typed.type === "text" ||
        typed.type === "textBlock"
      ) {
        parts.push(typed.text);
      }
    }
    return parts.join(" ");
  }
  // A single block rather than a list: same rules, one element.
  if (typeof content === "object") {
    return flattenContentToText([content]);
  }
  return "";
}

/** Best-effort string view of an AG-UI message content field. */
export function coerceText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) return flattenContentToText(content);
  return String(content);
}

/** Internal alias retained for existing imports. */
export const _coerceText = coerceText;

/**
 * Build a Strands `toolResult` content block from an AG-UI tool message body.
 *
 * AG-UI's wire shape requires `ToolMessage.content` to be a string. Frontends
 * (e.g. CopilotKit's `useHumanInTheLoop`) typically JSON-encode structured
 * results before transport, so the string the adapter receives looks like
 * `'{"accepted":true,"steps":[...]}'`. Forwarding that as a `text` block leaves
 * the LLM with two competing payloads: the original `toolUse.input` (full
 * args) and an opaque-looking JSON string in the result. The model often
 * defaults to the args.
 *
 * Strands' `ToolResultContentData` accepts a `JsonBlock` shape (see
 * `@strands-agents/sdk` `messages.ts`). When the message content parses as a
 * JSON object/array, emit it as `{ json: parsed }` so the LLM sees a real
 * structured result. Fall back to `{ text: ... }` for everything else.
 */
export function buildToolResultContent(
  content: unknown,
): { text: string } | { json: unknown } {
  const text = coerceText(content);
  const trimmed = text.trim();
  // Render-only frontend tools (e.g. CopilotKit `useComponent`) legitimately
  // produce an empty client tool result. Forwarding an empty `text` block to
  // the Strands model reaches providers that reject tool messages with empty
  // content (HTTP 400). Synthesize a non-empty acknowledgement instead. The
  // Python adapter has no equivalent synthesis on either its history or its
  // reconciliation path, so it still forwards the empty block; that divergence
  // is deliberate here rather than drift. The UI-bound TOOL_CALL_RESULT event is
  // emitted on a separate path and stays faithfully empty.
  if (trimmed.length === 0)
    return { text: "Tool executed successfully with no return value." };
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return { text };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object") {
      return { json: parsed };
    }
  } catch {
    // Not valid JSON, so fall through to text.
  }
  return { text };
}

/** Internal alias retained for existing imports. */
export const _buildToolResultContent = buildToolResultContent;

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Encode raw bytes to standard RFC 4648 base64 using pure ECMAScript.
 *
 * Avoids Node's `Buffer` global so callers running inside V8 isolates or
 * workflow sandboxes (such as Temporal workflows) need no Node polyfills.
 */
export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      BASE64_ALPHABET[(n >>> 6) & 63]! +
      BASE64_ALPHABET[n & 63]!;
  }
  const remaining = bytes.length - i;
  if (remaining === 1) {
    const n = bytes[i]! << 16;
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      "==";
  } else if (remaining === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      BASE64_ALPHABET[(n >>> 6) & 63]! +
      "=";
  }
  return out;
}
