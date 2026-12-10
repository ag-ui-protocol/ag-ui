# Changelog

## 0.0.2 — 2026-12-08

- Added a TypeScript `HttpAgent` client for the OpenAI Agents integration.
- Declared `identity.type` via `getCapabilities()`, so hosts can identify the agent framework.
- `RUN_STARTED` now declares protocol version "1.0", including the setup-failure fallback.
- `RUN_FINISHED` now carries an outcome: "cancelled" or "success" with `pending_tool_call_ids`.
- Package is now published publicly on npm.
- Example server moved to port 8031.

### Breaking changes

- `RUN_STARTED` and `RUN_FINISHED` wire payloads changed: added protocol version, outcome, and `pending_tool_call_ids` fields.
- Example server port changed to 8031; update any hardcoded endpoint references.
