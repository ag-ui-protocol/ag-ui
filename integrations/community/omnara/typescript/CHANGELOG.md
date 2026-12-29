# Changelog

## 0.0.3 — 2026-12-21

- New `fetchHonorsManualRedirect` option on `OmnaraAgentConfig` (default `false`). Every Omnara API request, including the event stream, goes through the global `fetch`. On React Native, and wherever the whatwg-fetch polyfill is installed, that `fetch` ignores `redirect: "manual"`, so these requests are now refused before they are sent unless this option is `true` (only a literal `true` opts in; any other value keeps the refusal). Set it only after you replace the global `fetch` with one that does not follow redirects. An API client passed as the constructor's second argument is used as is. See the `@ag-ui/client` changelog.

### Breaking changes

- On React Native and with the whatwg-fetch polyfill, `OmnaraAgent` fails until you replace the global `fetch` as described above and set `fetchHonorsManualRedirect: true`.

## 0.0.2 — 2026-12-08

- Added `identity.type` declaration via `getCapabilities()`, allowing hosts to identify the agent framework.
- Hosts (e.g. CopilotKit runtime telemetry) can now report this adapter's framework instead of leaving it undetermined.

### Breaking changes

None.
