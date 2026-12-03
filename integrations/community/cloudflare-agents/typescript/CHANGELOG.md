# Changelog

## 0.2.0 — 2026-12-03

- Tool approvals now claim the approval record one request at a time, preventing duplicate requests from both running the tool.
- Duplicate answers to an already-claimed approval are refused instead of re-running the model.
- Approvals require an explicit decision: `true`/`false`, `{ approved: boolean }`, or a cancelled entry.
- Tools can declare a value schema via `approvalValues` and read the value an approval was answered with.
- A denial may carry any value; the value schema only applies to approvals.
- Agents without `initialState` now run successfully; the client's `{}` is recorded instead of failing with RUN_ERROR.
- A null state set by an agent is recorded as null rather than falling back to `{}`.
- Value validation runs on the request's answers before claiming, so stale retries no longer call the validator.

### Breaking changes

- Approval answers now require an explicit decision; a bare value, null, missing payload, or misspelled decision is refused with INVALID_RESUME.
- Previously any non-no payload approved a call; now only `false`, `{ approved: false }`, or a cancelled entry denies, and other answers approve and pass the value to the tool.
- A value schema without `validate` (a bare `jsonSchema()`) is refused.
- Duplicate or late answers to a claimed approval now return INVALID_RESUME.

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
