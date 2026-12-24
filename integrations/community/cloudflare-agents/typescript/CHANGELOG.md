# Changelog

## Unreleased

- `CloudflareAgentsHttpAgent` now uses `streamParser` from `HttpAgentConfig` when set; omitted, it still auto-detects SSE vs protobuf. `@ag-ui/client` versions without `streamParser` support ignore the option and keep auto-detecting.

### Breaking changes

None.

## 0.2.2 — 2026-12-21

- `CloudflareAgentsHttpAgent.run()` now passes the `fetchHonorsManualRedirect` option it inherits from `HttpAgentConfig`. On React Native, and wherever the whatwg-fetch polyfill is installed, a run is refused before it is sent unless the agent has a `fetch` that does not follow redirects and `fetchHonorsManualRedirect: true`. Only a literal `true` opts in; any other value keeps the refusal. See the `@ag-ui/client` changelog.

### Breaking changes

- On React Native and with the whatwg-fetch polyfill, runs fail until you set `fetch` and `fetchHonorsManualRedirect: true` as described above.

## 0.2.1 — 2026-12-08

- Adapter now declares `identity.type` via `getCapabilities()`, letting hosts identify the agent framework (e.g. reported as `framework` in CopilotKit usage telemetry).

### Breaking changes

None.

## 0.2.0 — 2026-12-03

- Tools can opt in to value-bearing approvals with `approvalValues` and read the validated value with `run.approvalValue(toolCallId)`. The interrupt advertises the value schema. A `jsonSchema()` used with `approvalValues` must provide a runtime `validate` function.
- An explicit affirmative decision is still required to run a tool. The value schema applies to approvals. Denials and cancellations may omit the value. Any accompanying value is ignored.
- Requests sharing an approval store claim pending approvals one at a time. If another request claims an approval while a resume is in progress, the losing request returns `INVALID_RESUME` before the model or tool runs.
- When an approval store is configured, only answers matching a pending approval reach the value validator.
- Agents without `initialState` now record the client's `{}` state and can finish the run.
- An explicit `null` state is recorded as `null`.

### Breaking changes

- An affirmative approval carrying `value` now returns `INVALID_RESUME` when the tool has no `approvalValues` schema. In `0.1.0`, that field was ignored.

## 0.1.0 — 2026-11-17

- Added `withAGUI(Agent)`: an Agents SDK agent serves AG-UI from its Durable Object over HTTP (SSE) and WebSocket, one thread per Durable Object, with the agent's state as the thread's shared state.
- Added `run.streamTextOptions()`, which passes the run's instructions (context, system messages, state), messages, client tools and abort signal to `streamText` in one spread. A run warns about anything the client sent that the handler never used.
- Added `AGUIRun.request`, the originating HTTP request, for header forwarding, auth and tracing.
- Reasoning is kept: REASONING events, reasoning messages in the snapshot, and provider data (thinking and thought signatures, OpenAI reasoning items) round-trips through `encryptedValue`.
- Tool approvals (AI SDK `toolApproval` / `needsApproval`) become AG-UI interrupts and resume statelessly. The Durable Object records pending approvals, so a resume cannot approve a call the model never made, and an approved tool runs at most once. A rejection's result carries the user's reason (`payload.reason`).
- The agent never answers client tool calls; `RUN_FINISHED` lists them in `pendingToolCallIds` (left out for pre-1.0 clients).
- `MESSAGES_SNAPSHOT` keeps each step's assistant message in order.
- Server-side state changes between runs are no longer overwritten by a client's stale copy.

### Breaking changes

- The `ai` peer is now `^6 || ^7` (was `^5`), as Agents SDK 0.33 requires.
- `CloudflareAgentsClient` now speaks the `ag-ui:*` WebSocket frames `withAGUI` serves. `AgentsToAGUIAdapter` and the SSE/NDJSON helpers remain, deprecated.
- Input members the protocol does not define are stripped with a warning, and malformed known fields are refused before the run starts (400 over HTTP).
- A resume that leaves a waiting approval unanswered, leaves out its call or sends a result for it is refused with `RUN_ERROR` `INVALID_RESUME`.

## 0.0.2 — 2026-10-12

- Requires AG-UI 1.0 (`@ag-ui/core` / `@ag-ui/client` `>=1.0.0`). `RUN_STARTED` declares `protocolVersion`.
- Adds a Durable Object example Worker, used by the AG-UI Dojo.
- The package now ships its MIT license file.

### Breaking changes

None.
