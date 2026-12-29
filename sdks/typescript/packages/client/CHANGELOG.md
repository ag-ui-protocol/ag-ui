# Changelog

## Unreleased

- Added an opt-in SSE-only stream parser so browser consumers can omit the protobuf decoder. `HttpAgent` accepts `streamParser`; `sseStreamParser` and the `@ag-ui/client/sse` entry never import `@ag-ui/proto`. Default `HttpAgent` behaviour remains auto-detect SSE vs protobuf.
- `sseStreamParser` now errors on protobuf `Content-Type` instead of completing with no events. Parser setup is deferred until subscription so a throwing `streamParser` still runs failure and finalization. Unsubscribing cancels the HTTP reader, and a synchronous source is no longer dropped.

### Breaking changes

None.

## 1.0.9 — 2026-12-28

- For HTTP errors, the client now keeps at most 64 KiB of response bytes for diagnostics and cancels the reader at that limit.
- For bodies of 64 KiB or more, `error.payload` is a string ending in ` [truncated]`, even for valid JSON.
- Below the limit, valid JSON still parses when `Content-Type` includes `application/json`. The HTTP status remains available as `error.status`.
- The response detail in `error.message` is limited separately to 4,096 UTF-16 code units, plus ` [truncated]` when shortened.

### Breaking changes

- Large JSON errors now return a string preview in `error.payload`. Check its type before accessing fields and avoid relying on the full text of `error.message`.

## 1.0.8 — 2026-12-24

- `fast-json-patch` 3.2.0 or later is now required (was 3.1.1).
- A `STATE_DELTA` or `ACTIVITY_DELTA` that replaces, removes, moves or copies a key the state or activity content only inherits and does not hold itself (for example `toString` or `constructor`) is now handled like one for any other missing key: the whole delta is skipped and a `Failed to apply state patch` or `Failed to apply activity patch` warning is logged. Before, `replace` and `remove` on such a key were applied, and a `move` or `copy` from it could end the event stream with an error.
- `add` for such a key works as before, and so do all operations on a key the state holds itself.

Reported by Tomek Wytrębowicz (@tomalec), fast-json-patch maintainer. Thank you!

### Breaking changes

- Most apps need no change beyond the update. If your agent sends `replace` or `remove` for a key with an inherited name that the state does not hold yet, send `add` first. Deltas made with `compare` from `fast-json-patch` already do this.

## 1.0.7 — 2026-12-21

- JSON Patch `copy` operations now have a per-run budget. The copies of all `STATE_DELTA` and `ACTIVITY_DELTA` patches in one run may write at most 1,000,000 JSON values and 16 MiB (16,777,216 bytes) of estimated serialized size together. Each copy is charged before it is made.
- The copy budget starts over only when the client starts a run. No server event resets it, including `RUN_STARTED`.
- A patch whose copies do not fit is not applied: the state or activity content stays unchanged and a warning is logged. After the first refusal, every later copy in the same run is refused too. The error text is `JSON Patch copy size budget exceeded` for the size limit, and `JSON Patch operation <n> copies more than the <left> JSON values left of this run's copy budget (1000000 per run)` for the value limit.
- On React Native, and wherever the whatwg-fetch polyfill is installed, `fetch` ignores `redirect: "manual"`. On these runtimes, `HttpAgent` and `fetchWithoutRedirects` now refuse to send a request and fail with an `AGUIError` that starts `Refused to send a request to <origin>`. To send from these runtimes, supply a `fetch` that does not follow redirects and set the new `HttpAgentConfig.fetchHonorsManualRedirect: true` (or pass `{ fetchHonorsManualRedirect: true }` to `fetchWithoutRedirects`). Only a literal `true` opts in: `"true"`, `1` or any other value (for example from untyped config) keeps the refusal. See the HttpAgent docs, "React Native".

### Breaking changes

- `HttpAgent` no longer follows redirects, in Node and browsers too: any redirect fails the run, including http to https and a trailing slash. Set `url` to the endpoint's final URL.
- On React Native, and in any runtime with the whatwg-fetch polyfill installed (including test setups that install it globally), `HttpAgent` runs fail until the app supplies a `fetch` that does not follow redirects and sets `fetchHonorsManualRedirect: true`. Do not set the option with React Native's built-in `fetch`.
- A run whose JSON Patch copies go past 1,000,000 values or 16 MiB no longer applies those patches.

## 1.0.6 — 2026-12-19

- Fixed reducer state leaking across subscriptions; each subscription now starts from the agent's messages on subscribe.
- Fixed loss of collected updates when a stream errors while coalescing events; pending updates now emit before the error.
- Fixed coalesced error flush to tie emitted updates to finished events, avoiding lost burst changes.
- Preserved step boundaries, reasoning, and results when snapshot result IDs change or are reordered.
- Fixed matching of re-keyed tool callers when parallel calls change, keeping snapshot order.
- Prevented RUN_STARTED messages from aliasing caller input.
- Switched to tree-shakable Zod imports.

### Breaking changes

None.

## 1.0.5 — 2026-11-17

- `compactEvents` now preserves message order and snapshot boundaries across overlapping streams, fixing swapped parallel tool calls and deltas overwritten by mid-stream snapshots.
- Events arriving between overlapping streams now keep their arrival order, avoiding `STEP_STARTED`/`STEP_FINISHED` sequences rejected by `verifyEvents`.
- Reasoning message deltas (`REASONING_MESSAGE_CONTENT`) are now compacted like text messages, greatly reducing stored history size.
- Large replayed threads apply much faster via a `MessageLookup` index replacing full-list scans by message and tool call id.
- `AbstractAgent.clone()` now copies `resolvingPeerCeiling`, so clones retain all own fields.
- Enforcement now rejects missing, non-string, or inherited union discriminators.

### Breaking changes

- Event enforcement rejects missing, non-string, or inherited union discriminators that were previously accepted; verify emitted events conform.
- `compactEvents` output ordering and reasoning-delta compaction changed; re-verify any code depending on prior event ordering or raw reasoning deltas.

## 1.0.4 — 2026-11-05

- Stopped deep-cloning the entire thread per event; each update now copies only changed messages, removing quadratic cost on long threads.
- Emitted messages are read-only; emitted state and activity content are copied so consumer edits no longer leak into the reducer's working copy or later events.
- `threadId` is now a lazily-generated accessor, allowing agents to be constructed at Cloudflare Worker global scope without crashing.
- Reworked tool-result/call pairing: results are re-paired with their calls on run input, snapshot merges, and across reused call ids, human-in-the-loop, and reasoning messages.
- Tool results now placed in front of reasoning rather than after, fixing LangGraph/Mastra handling.
- Added a per-event entry budget to bound schema enforcement work against unbounded container sizes (CVE-2023-54404 mitigation).
- `zod` is now a peer dependency (`^3.25.18 || ^4.0.0`) instead of a direct dependency.
- Fixed dropped awaits on async `onNewMessage` and `onNewToolCall` hooks.
- Avoided serializing discarded unknown events.
- Mastra: `clone()` now carries `use()` middlewares onto cloned agents.

### Breaking changes

- `threadId` is now an accessor on `AbstractAgent`; subclasses declaring or overriding `threadId` as a field fail (TS2610). Assign it in the constructor instead.
- `threadId` is no longer an own property; it is absent from `Object.keys`, spread, and `JSON.stringify` until read.
- `zod` moved from a direct to a required peer dependency (`^3.25.18 || ^4.0.0`); applications must install a compatible zod.
- `AbstractAgent.middlewares` is now protected.
- Tool-result ordering and re-pairing behavior changed; re-verify any code relying on prior message ordering.

## 1.0.3 — 2026-10-15

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 1.0.2 — 2026-10-05

- The client now accepts more optional fields sent as `null` and treats them as absent, with one warning per field per run. Previously these failed the run.
- Events received before an agent's error (including `RUN_ERROR`) now reach `onEvent` and `onRunErrorEvent` instead of being dropped.
- HTTP stream cleanup failures no longer mask the original stream error.

### Breaking changes

None.

## 1.0.1 — 2026-09-29

- Fixed `connectAgent()` failing when reconnecting to a thread with pending interrupts; connects now read thread history without requiring resume answers.
- The resume/interrupt check now applies only to inputs that submit answers, allowing reloads to restore interrupted threads.

### Breaking changes

None.

## 1.0.0 — 2026-09-17

- Adds the 1.0 enforcement pipeline that runs after middleware: strip against the schema and validate.
- Adds protobuf wire support and compatibility middleware.
- Snapshot metadata now lets a producer declare only its authoritative activity types, so projectors like A2UI middleware don't delete activity other producers own.
- MESSAGES_SNAPSHOT now applies in snapshot order instead of appending unseen messages at the end, repairing re-keyed message ordering.
- Fixes scoped activity deletion without reordering history and preserves full activity snapshot authority.
- Bounds the replay buffer and caps SSE and protobuf framing buffers to avoid retaining entire responses.
- Stops upstream reads and cancels the HTTP reader on stream failure, not only on completion.
- Reasoning events no longer overwrite an activity message sharing the same id.
- Each run now gets its own set of blocked tool-call IDs, so a stalled run's filtered events are no longer leaked.
- FilterToolCallsMiddleware clears blocked tool-call IDs on run boundaries.
- Guards JSON.parse and surfaces stream errors in legacy convert and a2a middleware.

### Breaking changes

- The wire protocol version is now the generated PROTOCOL_VERSION ("1.0").
- Enforcement pipeline now runs after middleware and strips/validates against the schema, changing which events pass through.
- MESSAGES_SNAPSHOT ordering and activity-ownership semantics changed; re-verify snapshot handling.
- Framing buffers are now capped; oversized unbounded streams will error instead of growing.
