# Changelog

## 0.3.1 — 2026-12-08

- Adapter now declares `identity.type` via `getCapabilities()`, letting hosts identify the agent's framework.
- Enables accurate framework reporting in host telemetry (for example, CopilotKit usage telemetry).

### Breaking changes

None.

## 0.3.0 — 2026-10-12

- Requires AG-UI 1.0 (`@ag-ui/core` / `@ag-ui/client` `>=1.0.0`). Fixes the 0.2.0 crash on 1.0 tool messages whose content is a content-part array.
- Tool-result content parts are flattened to text; file sources are dropped with a warning.

### Breaking changes

None.
