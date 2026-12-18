# Changelog

## 0.3.2 — 2026-12-18

- Requires the bundled Claude Code CLI (2.1.350) at runtime; SDKs upgraded with native recovery checks.
- Reads both verified history formats and marks newly appended records with the current version.
- Rejects unverified history records before rewriting them.
- Fixes dict/preset system prompts being stringified when appending state or context, which previously discarded preset settings.
- Writes large or file-based system prompts (with context or guidance) to a private temp file to avoid the Linux 128 KiB single-argument limit.
- Stages prompts for a CLI launched as another user in a reachable 0711 directory, using the child's inherited groups and a resolved staging root.

### Breaking changes

- Bundled CLI (2.1.350) is now required at runtime.
- Session upgrade is one-way; records are upgraded in place and legacy unverified records are rejected.
- Default deferral behavior changed; re-verify deferred tool retry assumptions.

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
