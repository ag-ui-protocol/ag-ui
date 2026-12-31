# Changelog

## Unreleased

- A subagent tool call still open when the parent turn ends (for example under a background subagent, or after an error result mid-subagent) no longer blocks the thread with "Claude SDK child tool calls remain unresolved". Only a genuinely deferred child call is retained and refused.
- A subagent child tool call dropped at turn end without a result is closed before `RUN_FINISHED` with a `TOOL_CALL_RESULT` saying it did not finish (`ABANDONED_CHILD_TOOL_RESULT`), so a successful run no longer leaves it in the client's pending tool calls. Child calls still stream live; a late answer for a closed child is not sent, and deferred calls stay pending.
- Threads already blocked by such a binding recover on the next new user message: the stale child entries are cleared and saved. A request that does not end in a user message (empty history, assistant-last, a trailing tool result or a resume) leaves the binding unchanged. Bindings saved by older releases do not record which child calls were deferred, so a genuinely deferred child call saved by an older release is cleared too, unless it is the binding's pending call.
- Long-running tool calls no longer let a run go silent: while a run is open and nothing has been sent for `heartbeatIntervalMs` (default 30 s, or `AG_UI_HEARTBEAT_SECONDS` in plain decimal seconds, read the same way by the Python adapter, so `0x10` or `1e1` is rejected; `0` disables; otherwise at least 1 s and at most 2147483647 ms, checked when the adapter is constructed), the adapter sends a `CUSTOM` `claude:heartbeat` event so hosts and proxies do not cut the connection.
- `null` means unset for `heartbeatIntervalMs`, as it does for `queryTimeoutMs`.
- `forwardedProps` keys starting with `openbot` (OpenBot host metadata such as `openbotRun`, `openbotThreadId`) are no longer logged as a warning on every run. They are dropped at debug level and never applied to Claude options, even if a custom whitelist names one. Other unknown keys still warn.

### Breaking changes

- `queryTimeoutMs` is validated when the adapter is built: `undefined`, `null` or `0` means no timeout; a negative value, `NaN`, `Infinity`, a value above 2147483647 ms or a non-number now throws. Before, a value past 2147483647 made `setTimeout` fire after 1 ms.

## 0.0.11 — 2026-12-18

- Upgraded Python and TypeScript Agent SDKs to use Claude Code CLI 2.1.350, with native recovery checks.
- The bundled CLI is now required at runtime.
- Reads both verified history formats; newly appended records are marked with the current version.
- Unverified records are rejected before rewriting.
- Session upgrade is one-way; tool retries are deferred by default.

### Breaking changes

- Requires the bundled CLI at runtime.
- Session upgrades are one-way and cannot be reverted.
- Unverified history records are now rejected.

## 0.0.10 — 2026-12-08

- Implements `getCapabilities()` to declare `identity.type`, letting hosts identify the adapter's framework (e.g. in CopilotKit usage telemetry).

### Breaking changes

None.

## 0.0.9 — 2026-11-11

- Fixed `clone()` of `ClaudeAgentAdapter`, which previously lacked state maps and threw "Cannot read properties of undefined (reading 'has')" in hosts that clone agents per request, such as CopilotKit runtime.
- Clones now share per-thread state (bindings, admitted, activeQueries, sessions) with the original.
- Frontend tool parameter schemas are now converted from JSON Schema recursively, preserving nested object properties, array item schemas, required fields, enums, const, nullable/union types and descriptions.
- Nested objects no longer strip undeclared keys during parsing.
- Preserved raw frontend outcomes during native recovery and replay saved tool results after executor failure.
- Preserved final assistant identity without streaming and reconciled superseded recovery deliveries.
- Accept public interrupt answers and saved-result retries.
- Recover child dependency graphs, internal state, parallel root and frontend results across restarts from canonical history.
- Clear completed diagnostics after child results and keep recovery guards across interrupted bridges.
- Recover native child approvals without event storage.

### Breaking changes

- Frontend tool parameter schemas now carry nested structure instead of collapsing to `any[]` or open records; verify agents relying on the previous loose shapes.

## 0.0.8 — 2026-10-21

- Fixed queued SDK recovery turns to wait for each turn to finish before proceeding.
- Completed batches are now cleared before later failures to avoid stale state.
- Deferred batches are persisted before interrupted streams.
- Unsupported pending tool batches are retained and rejected rather than silently dropped.
- Unresolved child tool identities are retained during recovery.
- SDK middleware tools now complete correctly and recovery input is retained.
- Historical errors and results are preserved in metadata during approval recovery.

### Breaking changes

None.

## 0.0.7 — 2026-10-15

- Preserves split content and renders qualified tool names.
- Recovers default frontend tool calls and reconciles state snapshots.
- Preserves profile context and expires local bindings.
- Restores frontend tool results through ready MCP transport, including failure status.
- Restores original sessions and supports native deferred approvals.
- Retains native structured tool result envelope and canonical frontend payloads.
- Retains media diagnostics and native tool names.

### Breaking changes

- Tool result serialization and frontend payload format changed; re-verify handling of tool names, result envelopes, and failure statuses.

## 0.0.6 — 2026-10-12

- Runs no longer load the host's `~/.claude` settings or the working directory's `CLAUDE.md`. Recent `@anthropic-ai/claude-agent-sdk` 0.2 releases load them when `settingSources` is omitted; the adapter now defaults it to `[]`. Pass `settingSources` to opt back in.

### Breaking changes

None.

## 0.0.5 — 2026-10-12

- Requires AG-UI 1.0 (`@ag-ui/core` / `@ag-ui/client` `>=1.0.0`). `RUN_STARTED` declares `protocolVersion`.
- Audio and video parts are skipped with a warning; tool-result content parts are flattened to text, and file sources are dropped with a warning.
- After a display-only frontend tool, the adapter no longer resumes with an empty prompt, so the `followUp: false` workaround is no longer needed.

### Breaking changes

None.

## 0.0.4

- Publish the declared MIT license and license file in the npm package.
