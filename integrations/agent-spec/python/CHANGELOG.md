# Changelog

## Unreleased

- Assistant text is emitted as `TEXT_MESSAGE_START` / `TEXT_MESSAGE_CONTENT` / `TEXT_MESSAGE_END` instead of `TEXT_MESSAGE_CHUNK`. The chunk form relies on the consumer expanding it, which the Python SDK does not do, so chunk-only streams rendered no message. Streaming is unchanged: one `TEXT_MESSAGE_CONTENT` per model chunk, with the message held open until the response completes.

## 0.2.0 — 2026-10-12

- Requires AG-UI 1.0 (`ag-ui-protocol>=1.0.0`). `RUN_STARTED` declares `protocol_version`.
- Content-part arrays on user and tool messages are flattened to text; media and file-source parts are skipped with a warning. Developer messages map to system instructions, and activity and reasoning messages are ignored instead of raising.
- WayFlow flows get the last user message as input. A run without one fails with `RUN_ERROR` instead of an `IndexError`.
- The endpoint helper forwards FastAPI route kwargs (`name`, `tags`, `dependencies`, …).

### Breaking changes

None.
