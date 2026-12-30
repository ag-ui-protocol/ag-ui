# Changelog

## 0.0.5 — 2026-12-21

- Runs follow `@ag-ui/client`'s React Native rule: on React Native, and wherever the whatwg-fetch polyfill is installed, a request is refused before it is sent unless the agent has a `fetch` that does not follow redirects and `fetchHonorsManualRedirect: true` (inherited from `HttpAgentConfig`). Only a literal `true` opts in; any other value keeps the refusal. See the `@ag-ui/client` changelog.
- `getCapabilities()` follows the same rule. Without the opt-in, it still uses the global `fetch`. With `fetchHonorsManualRedirect: true`, it now uses the agent's configured `fetch` (`config.fetch`, or the global `fetch` when none is set), because the opt-in describes that `fetch`.

### Breaking changes

- On React Native and with the whatwg-fetch polyfill, runs and `getCapabilities()` fail until you set `fetch` and `fetchHonorsManualRedirect: true`.
- With `fetchHonorsManualRedirect: true`, capability discovery goes through `config.fetch` instead of the global `fetch`.

## 0.0.4 — 2026-12-08

- Declares `identity.type` on the adapter so hosts can identify the agent's framework via AG-UI capabilities.
- `getCapabilities()` now reports framework identity used by hosts such as CopilotKit for telemetry.

### Breaking changes

None.

## 0.0.3 — 2026-10-12

- Updated framework adapter to the 1.0 data models, following part renames, flattening tool result content to text where the provider requires it, and naming dropped parts by wire type.
- File sources that would send a provider handle are now dropped with a warning.
- Added MIT LICENSE file and `license` field to the published package.

### Breaking changes

- Requires `@ag-ui/core` and `@ag-ui/client` >=1.0.0 as peer dependencies.
- Part renames and tool result content flattening change wire output; re-verify against providers.
- Unsupported file sources are now dropped instead of forwarded.
