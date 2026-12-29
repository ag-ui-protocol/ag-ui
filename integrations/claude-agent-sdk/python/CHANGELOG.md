# Changelog

## Unreleased

- A subagent tool call still open when the parent turn ends (for example under a background subagent, or after an error result mid-subagent) no longer blocks the thread with "Claude SDK child tool calls remain unresolved". Only a genuinely deferred child call is retained and refused.
- A subagent child tool call dropped at turn end without a result is closed before `RUN_FINISHED` with a `TOOL_CALL_RESULT` saying it did not finish (`ag_ui_claude_sdk.ABANDONED_CHILD_TOOL_RESULT`), so a successful run no longer leaves it in the client's pending tool calls. Child calls still stream live; a late answer for a closed child is not sent, and deferred calls stay pending.
- Threads already blocked by such a binding recover on the next new user message: the stale child entries are cleared and saved. A request that does not end in a user message (empty history, assistant-last, a trailing tool result or a resume) leaves the binding unchanged. Bindings saved by older releases do not record which child calls were deferred, so a genuinely deferred child call saved by an older release is cleared too, unless it is the binding's pending call.
- Long-running tool calls no longer let a run go silent: while a run is open and nothing has been sent for `heartbeat_interval` seconds (default 30, or `AG_UI_HEARTBEAT_SECONDS` in plain decimal seconds, read the same way by the TypeScript adapter; `0` disables; otherwise from 1 to 2147483.647, checked when the adapter is constructed, and any bad value, a string or `bool` included, raises `ValueError`), the adapter sends a `CUSTOM` `claude:heartbeat` event so hosts and proxies do not cut the connection.
- `query_timeout_seconds` is validated when the adapter is built: `None` or `0` means no timeout; a negative, NaN or infinite value, a `bool`, a non-number, or a value above 2147483.647 s (the TypeScript adapter's maximum) raises `ValueError`. The default stays 300 s; heartbeats do not extend it.
- A query timeout that runs out while the client is not reading (backpressure) now ends the run with `RUN_ERROR` when the client reads again, instead of cancelling the run. At the deadline the adapter requests an interrupt of the query; a worker that has not stopped 5 s later is retired (native child recovery is stopped at the deadline). An external cancellation is not a timeout: it still ends the run as a cancellation, without `RUN_ERROR`.
- A run that ends before its query does (the client leaves, the run is cancelled or times out) now interrupts that query, so the thread's next run no longer queues behind it. A worker that does not stop within 5 s is replaced; it is closed in the background, and `shutdown()` waits up to 20 s for that to finish. Without a session binding store, a replaced worker's Claude session id is kept as the thread's binding (unless it already has one), so the thread's next run resumes that session on a new client, or ends with `RUN_ERROR` if the SDK no longer has its transcript. A run that completes keeps its worker and session as before, unless its cleanup stops the worker: a run that used the loopback MCP server (an in-process `ag_ui` server) stops its worker when it ends, and the thread's next run resumes the session from its binding on a new one.
- `forwarded_props` keys starting with `openbot` (OpenBot host metadata such as `openbotRun`, `openbotThreadId`) are no longer logged as a warning on every run. They are dropped at debug level and never applied to Claude options, even if a custom whitelist names one. Other unknown keys still warn.

## 0.3.1 — 2026-12-18

- Requires the bundled Claude Code CLI 2.1.350 at runtime; upgrades Python and TypeScript Agent SDKs together.
- Reads both verified history formats and marks newly appended records with the current version; session upgrade is one-way.
- Rejects unverified history records before rewriting them.
- Large file/dict system prompts with appended context or run guidance are now written to adapter-owned temp files, avoiding the Linux 128 KiB single-argument limit that could stop the CLI.
- Dict system prompts (preset, custom, file) are preserved when appending state/context instead of being stringified.
- Prompts for a CLI launched as another user are staged in a reachable 0711 directory, using the child's inherited groups and a resolved staging root.

### Breaking changes

- Runtime now requires the bundled CLI 2.1.350; prior opt-in native recovery requiring CLI 2.1.306 is incompatible with these pins.
- Session history upgrade is one-way; newly appended records are marked with the current version.
- Unverified history records are rejected before rewriting.

## 0.3.0 — 2026-12-01

- Added an opt-in preview of trusted OpenBot run guidance. Authorized callers can send a standing role and tool guidance in AG-UI context or through legacy leading system messages. The preview leaves `openbot.runGuidance` v1 unadvertised.
- Documented how system prompt changes on resume affect preserved thinking and prompt caching.

## 0.2.4 — 2026-11-11

- Stopped sending `threadId`/`runId` on `TEXT_MESSAGE_*` and `TOOL_CALL_*` events, which the AG-UI 1.0 schema rejects; avoids `[ag-ui][enforce]` strip warnings.
- Task tool calls now open an `ActivitySnapshotEvent`/`ActivityDeltaEvent` activity so frontends can render dispatched subagents distinctly; activities close on teardown and matching tool results.
- Preserve raw frontend outcomes and replay saved tool results during native recovery after executor failure.
- Preserve final assistant identity when not streaming.
- Reconcile superseded recovery deliveries and accept public interrupt answers and saved-result retries.
- Recover child dependency graphs, internal state, parallel root results, and native child approvals across restarts.
- Clear completed diagnostics after child results; keep recovery guards across interrupted bridges.

### Breaking changes

- `TEXT_MESSAGE_*` and `TOOL_CALL_*` events no longer include `threadId`/`runId`; consumers relying on those fields must read them from `RUN_STARTED` or other run-level events.

## 0.2.3 — 2026-10-21

- Clear completed tool batches before later failures to avoid stale state.
- Persist deferred batches before interrupted streams so recovery works correctly.
- Retain and reject unsupported pending tool batches instead of leaving them unresolved.
- Complete SDK middleware tools and retain recovery input during recovery.
- Retain unresolved child tool identities across parallel tool calls.
- Preserve historical errors and results in metadata during approval recovery.

### Breaking changes

None.

## 0.2.2 — 2026-10-15

- Preserve split content and render qualified tool names.
- Recover default frontend tool calls and reconcile state snapshots.
- Preserve profile context and expire stale local bindings.
- Restore frontend tool results through a ready MCP transport.
- Use Python's native tool error flag when reporting tool failures.
- Preserve frontend result failure status instead of dropping it.
- Restore original sessions and support native deferred approvals.
- Retain native structured tool result envelopes and media diagnostics.
- Preserve rich results and canonical frontend payloads.

### Breaking changes

- Tool error reporting now uses the Python-native error flag; re-verify consumers that inspect tool result failure status or error semantics.
- Structured tool result envelope and frontend payload serialization changed; re-check code parsing tool results or snapshots.

## 0.2.1 — 2026-10-12

- Runs no longer load the host's `~/.claude` settings or the working directory's `CLAUDE.md`. `claude-agent-sdk` 0.2 loads them when `setting_sources` is unset; the adapter now defaults it to `[]`, as 0.1 behaved. Pass `setting_sources` to opt back in.

### Breaking changes

None.

## 0.2.0 — 2026-10-12

- Requires AG-UI 1.0 (`ag-ui-protocol>=1.0.0`). `RUN_STARTED` declares `protocol_version`.
- Audio and video parts are skipped with a warning; other multimodal input is preserved.
- Errored turns end with `RUN_ERROR` instead of `RUN_FINISHED`, without duplicate assistant messages.
- Tool calls on the non-streaming fallback path carry `parent_message_id` (#2118).
- Sessions survive input errors.
- The endpoint helper forwards FastAPI route kwargs (`name`, `tags`, `dependencies`, …).

### Breaking changes

None.
