# Changelog

## 0.2.2 — 2026-12-15

- Requires SDK 0.1.9 for pooled connections.
- Reserves internal harness names and names exposed by MCP servers, normalizing comparisons.
- Retains scoped MCP events filtered by the SDK.
- Honors approval decisions and retains workspace policies.
- Distinguishes frontend tools from harness and MCP calls.
- Demo server default port moved from 8027 to 8029 to avoid Dojo port conflicts.

### Breaking changes

- Minimum SDK version raised to 0.1.9 for pooled connections.
- Harness and MCP-exposed names are now reserved; conflicting names may be rejected or normalized.
- Antigravity demo server default port changed to 8029; update any hardcoded references.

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
