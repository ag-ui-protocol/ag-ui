# Changelog

## Unreleased

- When a provider reuses a tool-call ID after a result, Mastra gives the next call a fresh AG-UI ID and emits its full lifecycle. A frontend call stays in `pendingToolCallIds` until its own result arrives (#3599). The fresh IDs of calls still open carry over when a run pauses and resumes, and an ID with a result in the incoming messages is not used again. With `streamServerToolCalls`, a call that reuses the ID of a backgrounded call now starts on its own, and the backgrounded call is answered first.
- Subclasses can override `constructClone(config)` to preserve their `run()` behavior and supply any required constructor arguments. By default, `clone()` still creates a base `MastraAgent`. It copies the public alias, headers and middleware list onto the fresh instance.
- `getCapabilities()` now declares the adapter package version as `identity.metadata.adapterVersion`, so a host can tell which bridge release an app runs.
- Durable agents registered on a `Mastra` instance accept valid approval and resume answers again.
- Declined tool calls return a `TOOL_CALL_RESULT` with the decline reason on newer Mastra versions, which report them as `tool-output-denied`.
- A `cancelled` entry for a suspended tool waits up to two seconds for the paused run to be stored before it is matched, so a mismatched entry ends with `MASTRA_INTERRUPT_NOT_PENDING` in that case too.

## 2.2.0 — 2026-12-30

- Durable agent runs now end at tool suspensions; adapter passes `closeOnSuspend` on local and remote `stream()` calls, preventing hung runs (fixes #3485).
- Local resume entries must match the pending interrupt; answers from a different thread or resource are refused with `MASTRA_INTERRUPT_NOT_PENDING`. Remote agents are not checked.
- Cancelled resume entries are now matched to the paused call; mismatched entries end with `MASTRA_INTERRUPT_NOT_PENDING` instead of declining the current pause.
- Server tools are kept when a client tool shares a name with an agent, memory or default toolset tool; the client tool is dropped with a warning.
- Subclasses can override the new `constructClone(config)` to keep their own type and state in `clone()`. By default, `clone()` still returns a base `MastraAgent`.
- Raised `fast-json-patch` requirement to `^3.2.0`.

### Breaking changes

- For local agents, a resume entry must match the pending interrupt of the same thread and resource. Any other answer ends the run with `MASTRA_INTERRUPT_NOT_PENDING`. This includes a run that paused under one `resourceId` and is answered under another, for example a guest who signs in before answering.
- Requests for one thread should go to one server process at a time. A local agent that isn't registered on a `Mastra` instance must pause and resume in the same process and on the same agent object.
- Local interrupt ids now carry an extra unique suffix; clients must send the id back unchanged.
- Client tools sharing a name with a server-side tool are now dropped with a warning instead of being offered.

## 2.1.1 — 2026-12-08

- `@mastra/client-js` is now an optional peer dependency; loaded dynamically only in the remote capability probe branch.
- Local agent typing stays strict without `@mastra/client-js`, falling back to local agents when the peer is absent.
- Fixed step boundaries, reasoning, and results being lost when snapshot results change or reorder IDs.
- Documented that TypeScript projects without `@mastra/client-js` may need `skipLibCheck`.

### Breaking changes

- Verify local agent typing after upgrade: without `@mastra/client-js`, `agent` previously accepted anything under `skipLibCheck` but is now strict.

## 2.1.0 — 2026-11-27

- Added `registerCopilotKit` entry at `@ag-ui/mastra/copilotkit-2` for CopilotKit 2.x, importing the runtime from `@copilotkit/runtime` instead of the removed `@copilotkit/runtime/v2`.
- Both CopilotKit entries share one route implementation, so routes behave identically.
- Optional peer dependency now accepts `^1.76.0` or 2.x.
- Adapter version is now declared in capabilities identity.
- Added per-run guidance and capability discovery. In-process agents on supported Mastra versions enable run guidance by default. [Run guidance setup](https://github.com/ag-ui-protocol/ag-ui/blob/4ac19c6da6b816c9bc424e995ac349b994ece0b8/integrations/mastra/typescript/README.md#per-run-guidance)

### Breaking changes

- If a custom tool or prompt callback on an in-process agent reads `OpenBot standing role` or `OpenBot granted tools guidance` from `requestContext.get("ag-ui").context`, set `runGuidance: false` to keep those entries available to that callback. When guidance is enabled, the adapter handles the two reserved entries at the model boundary. Ordinary context still reaches callbacks.
- The adapter creates a fresh `RequestContext` per run with either setting and copies host-provided values into it. If your code relied on the adapter writing run context into the original object, read it from the `RequestContext` passed to the callback instead.

## 2.0.2 — 2026-10-27

- RUN_FINISHED now carries Mastra's finish reason unchanged on `metadata.mastra.finishReason` when reported; cancelled runs carry none.
- Added `subagentVisibility: "hidden" | "attributed"` option (default `"hidden"`); attributed mode maps each Mastra delegation to an AG-UI 1.0 subagent invocation.
- Run usage now counts delegated sub-agents' token usage by adding each forwarded `finish` once, in both visibility modes.
- Fixed loss of sibling tool calls across suspension.
- Fixed tool ownership not being preserved across text segments.
- Fixed `use()` middlewares not carrying onto cloned agents, so they now run on clones CopilotKit serves.

### Breaking changes

- `AbstractAgent.middlewares` is now protected; subclasses building their own clones must account for this access change.

## 2.0.1 — 2026-10-12

- Fixed `selectNewMessages` to forward the contiguous tail from the first unstored message, instead of dropping every message whose id Mastra had stored.
- Prevents tool messages and text streamed after frontend tool results from being incorrectly re-counted as new on later runs.

### Breaking changes

None.

## 2.0.0 — 2026-10-12

- Migrated the adapter to AG-UI 1.0; interrupts now flow only through the RUN_FINISHED interrupt outcome and `RunAgentInput.resume`.
- Fixed tool-result URL handling: image/document URLs are sent as URL items instead of base64 media, so providers no longer reject them.
- Preserved URL and provider file sources in replayed tool results across turns.
- Resumed tool calls now stay under the native message id, avoiding duplication and misplaced text.
- Failed server tool calls now answer with their error; A2UI render and bridge-owned calls are answered before RUN_FINISHED.
- At most one interrupt is reported per run so threads stay resumable.
- Reasoning replay fixed: late artefacts attributed by span, redacted blocks kept, and encrypted values emitted on early run end.
- `getCapabilities` now declares only guaranteed capabilities and warns when agent memory cannot be read.
- TOOL_CALL_RESULT content kept schema-valid; sourceless parts dropped and media sources labelled by content.
- Malformed tool approval answers now fail the run with `MASTRA_INVALID_TOOL_APPROVAL` instead of silently declining.
- Drained-run outcomes preserved when a stop lands during trace/usage/snapshot reads.

### Breaking changes

- Requires `@ag-ui/core` and `@ag-ui/client` >=1.0.0; optional `@copilotkit/runtime` peer raised to ^1.76.0.
- Removed the legacy CUSTOM `on_interrupt` event, `forwardedProps.command` resume input, and `emitInterruptOutcome` option; use the RUN_FINISHED interrupt outcome and `RunAgentInput.resume`.
- Removed the legacy binary content part and the ignored `registerCopilotKit` serviceAdapter option.
- Tool-result URLs now serialize as URL items, not base64 media; re-verify wire output.
- `getCapabilities` no longer claims reasoning support or encryption, and declares shared state only for local agents with working memory.
- Only one interrupt per run is emitted; multi-pause runs previously reported all pauses.
- Tool approval accepts only `true`/`{ approved: true }` to approve and declines only on cancel or `{ approved: false }`; other answers fail the run.

## 1.1.6 — 2026-10-01

- Fixed resumed tool calls being released under a generated message id when output arrived before Mastra announced the turn's message id, which could duplicate the call on the next turn.
- Early-arriving output now waits behind the call and replays in order once the native id is known, with a bounded buffer falling back to the run's own id.

### Breaking changes

None.

## 1.1.5 — 2026-09-30

- Native tool approvals (requireApproval / requireToolApproval) now surface as interrupts with reason `mastra:tool_approval` and complete via Mastra's approveToolCall / declineToolCall.
- Malformed tool approval answers now fail the run with a `RUN_ERROR` coded `MASTRA_INVALID_TOOL_APPROVAL`, leaving the approval pending.
- Failed runs now end with exactly one `RUN_ERROR` event before completing the Observable; cancellation settles without `RUN_ERROR`.
- Resumed tool calls stay under the message that owns them, and resumed text gets a new continuation id instead of appending to an old message.
- Resume is decided by the entry's status, not the payload; a resolved entry with no payload resumes rather than declines.
- `RunAgentInput.resume` now takes precedence over the deprecated `forwardedProps.command`.
- Original attachment filenames and image MIME types are preserved in native memory.
- Per-run remote handles are reused instead of rebuilt, fixing 404s when configured agentId differs from the backend agent.
- Public agentId aliases are retained across clone() and runtime aliases; empty configured agentId is treated as unset.
- Adapter validators come from `@ag-ui/core/schemas` and follow the 1.0 part renames.
- CopilotKit peer dependency is now optional.

### Breaking changes

- Tool approval resume now approves only on `true` or `{ approved: true }` and declines only on cancelled, legacy `false`, or `{ approved: false }`; any other answer fails the run.
- Failed runs now emit a terminal `RUN_ERROR` event where previously none was emitted; consumers relying on the prior behavior should re-verify.
- `RunAgentInput.resume` now overrides `forwardedProps.command`; verify resume handling.
- Resume behavior is now driven by entry status rather than payload value; re-verify resume/decline flows.
- Adapters follow 1.0 model part renames and flatten/drop parts per provider; re-verify content handling.

## 1.1.4 — 2026-09-14

- Server tools can now show a live "running" step via opt-in `MastraAgentConf` live `TOOL_CALL_START` emission.
- Resumed runs now receive the frontend tools of the run they continue, so frontend-only agents no longer end with no output.
- Mastra `tripwire` chunks now surface their reason as assistant text instead of ending the run silently; terminal retry reasons are preserved.
- Developer messages are now forwarded (mapped to user role) instead of being dropped.
- Thread-scoped working memory is now seeded on a new thread, preventing "Thread not found" errors on the first turn.
- Resume now emits `TOOL_CALL` start/args/end before the result and preserves streamed tool arguments.
- Replay conversion recovers from malformed or concatenated tool-call argument strings instead of failing all later runs.
- Results paired with skipped replay calls are now dropped; suppressed spurious warning on brand-new threads.

### Breaking changes

None.

## 1.1.3 — 2026-09-08

- Report remote token usage from Mastra runs.
- Add `onTextBuffered` callback so segment identity is preserved when `useProcessedFinalText` buffers deltas past a tool-call boundary.
- Honour a caller-supplied client abort signal by chaining it into the run's controller instead of overriding it.
- Cancel remote runs at the producer via a per-run cloned client, stopping server-side production and billing on abort.
- Give each assistant text segment its own continuation id.
- Propagate cancellation from Observable teardown.
- Settle aborted runs instead of silently dropping chunks.

### Breaking changes

- Peer dependency floors for ag-ui core and client raised to 0.0.58.
