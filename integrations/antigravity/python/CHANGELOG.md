# Changelog

## 0.2.2 — 2026-12-15

- When tool approval is enabled, MCP calls still prompt for approval even if a frontend tool has the same name. Events for these calls include the server name.
- Approved commands can run within the workspace policy. Denied commands stay blocked.
- Built-in tools retain their events. Frontend tools continue to run without a second approval prompt.

Thanks to Qedix by Qohere (@qedix) for reporting an issue fixed in this release.

### Breaking changes

- The minimum supported version of `google-antigravity` is now 0.1.9 for pooled connection support.
- Rename frontend tools that conflict with a built-in name, a harness alias or a locally registered Python tool. The adapter ignores case and surrounding whitespace when checking for conflicts.
- The Antigravity demo server now defaults to port 8029 to avoid Dojo port conflicts. Update any hardcoded references to port 8027.

## 0.2.1 — 2026-10-06

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 0.2.0 — 2026-10-05

- Added `max_tool_calls_per_turn` to bound the number of tool calls (custom, frontend, and built-in) within a single turn, enforced via a pre-tool-call decide hook.
- Prevents turns from running tool cycles indefinitely after a client disconnects.
- Off by default; existing behavior is unchanged unless the limit is set.

### Breaking changes

None.
