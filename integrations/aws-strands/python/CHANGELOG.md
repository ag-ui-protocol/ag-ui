# Changelog

## Unreleased

- Leave tool calls without a result out of the history rebuilt from the client's messages (`replay_history_into_strands`, no session manager). The model is called on the rest of the conversation, and a server tool runs when the model asks for it in the run. When the messages end on such a call and no user turn or tool result is left last, the run finishes without calling the model. Late tool answers arriving after the assistant has moved on with a plain-text turn are recovered onto the question or trailing user turn under a shared replay/recovery URL fetch budget without erasing the intervening assistant turn (#3747). Approval and interrupt resumes, and calls with a result, are unchanged.
- Add `StrandsHarnessAgent`, a separate entry point that serves a Strands harness (`strands-harness`) over AG-UI, Python only. It calls `create_harness` once per thread instead of cloning a template, which a harness does not survive: its context manager, memory and background tasks stay on the template while the tools that need them are carried to every thread. Takes the `create_harness` options as a mapping or a per-thread callable; install `strands-harness` beside this package (it is not a dependency: it needs `strands-agents` 1.65+). Everything after the build is `StrandsAgent`.
- Publish approvals raised by Strands' own `HumanInTheLoop` gate (`interventions=[HumanInTheLoop()]`, and the harness's `interventions="ask"` / `"smart"`) as `tool_call` approval interrupts, answered with `{"approved": bool}`. They were published as generic interrupts and answered with the generic envelope, which the gate reads as a denial, so no such call could ever be approved.
- Announce background-task results. Strands hands a finished background task back by writing a tool use and its result into the conversation without streaming either; the client now receives them as a tool call with its result, in `MESSAGES_SNAPSHOT` too, and the model's answers on either side stay separate messages.
- Fix request context staying in the conversation when a Strands context injector is on the agent (the SDK's `ContextInjector`, which a harness uses for its environment and todo notes). The injector copies the latest user turn while `RunAgentInput.context` is placed in it for the model call, and the copy kept the context for good: every later turn re-sent it, stale, beside the new one.
- Fix a client tool that Strands' approval gate held running on to the model once approved. The approved call now ends the run for the client to execute, as any client tool call does; before, the model was called again on the adapter's placeholder result and the client never ran the tool.
- Add `StrandsAgentConfig.thread_idle_timeout`, in seconds. Each thread's agent was kept for the life of the process, so memory grew with every thread served. With a timeout, a thread that has had no run for that long is forgotten and its agent shut down, and its next run rebuilds it from its session or from the client's history. Checked when a run starts; a thread with a run in progress, an unanswered interrupt or a frontend tool waiting for its result is kept. `None`, the default, keeps every thread as before.
- The harness's `interventions` decide about the harness's own tools only. A tool the client sends with a run goes straight to the client: a client runs a frontend tool as soon as it is shown the call, so an approval the server asked for would be answered after the tool had run.
- Add the Python-only `THREAD_AGENT_BUILD_ERROR` terminal code, for a thread's harness that cannot be built.
- `StrandsHarnessAgent.shutdown()` waits for the runs in flight before it closes any thread's harness. A run that arrives while it is at work ends with the new Python-only `SHUTTING_DOWN` terminal code.
- Fix a client tool that Strands' approval gate refused being left without a result. The gate's refusal is now sent as the call's `TOOL_CALL_RESULT`; before, the call stayed unanswered in the conversation, where a client reads it as its own to run.
- Warn, once, when an interrupt from Strands' `HumanInTheLoop` gate arrives and the gate cannot be found on the agent. The gate is found through SDK internals; if a release moves them, approvals are published as generic interrupts, which the gate reads as denials.
- `StrandsAgent._build_thread_agent` is the one place a thread's agent is built, so a subclass can build it another way.
- Fix a tool of the agent's own being treated as a client tool when the client declares a tool under the same name. The registry keeps the agent's tool, so the call runs on the server, but its `TOOL_CALL_RESULT` was dropped, and a call Strands' approval gate had approved ended the run for a client with nothing to execute. A name the registry holds natively is now the agent's tool everywhere in a run.
- Fixed `StrandsHarnessAgent` options with `messages` give every thread its own copy of that list. The SDK appends to the list it is given, so with history replay off one thread's conversation became the next thread's starting history.
- `thread_idle_timeout` is keyword-only on `StrandsAgentConfig`, so the positional meaning of the fields after it is unchanged, and it is refused together with `agents_by_thread`: a map handed in may be in use by another wrapper, whose runs this one cannot see. `StrandsHarnessAgent.shutdown()` raises for the same reason on an agent given its own map.
- Overlapping `StrandsHarnessAgent.shutdown()` calls share one drain. Cancelling a caller stops its wait, not the drain, and runs stay refused until the drain is done.

- Add `StrandsAgentConfig.subagent_visibility` (`"inline"` default, `"attributed"`, `"hidden"`) for agents-as-tools (`Agent.as_tool()` or a generator tool re-yielding another agent's stream), Python only. `"attributed"` maps each invocation to an AG-UI subagent run: `SUBAGENT_STARTED` naming the spawning call as `parentToolCallId`, the sub-agent's text, reasoning and tool calls tagged with its `subagentRunId`, nested sub-agents linked by `parentSubagentRunId`, `SUBAGENT_FINISHED` or `SUBAGENT_ERROR` (code `STRANDS_SUBAGENT_ERROR`) before the spawning call's result, `SUBAGENT_ERROR` (code `STRANDS_SUBAGENT_ABANDONED`) for a sub-agent closed with no result before its loop ended, any tool call it left open ended first, and its messages in `MESSAGES_SNAPSHOT` attributed, under its own spawning tool's `skip_messages_snapshot`. In that mode, sub-agent messages a client sends back are kept out of the parent model's history and still echoed in the snapshot. `"inline"` keeps the existing behavior; `"hidden"` shows only the spawning call and its result.
- Deliver user audio attachments as native Strands audio blocks, so they reach the model and persist in session history (file and snapshot sessions) byte for byte. Requires strands-agents 1.53.0+; on older SDKs the attachment is reported in `MediaDropped` with the reason `installed strands-agents does not support audio input (requires >= 1.53.0)`. Unsupported audio MIME types are reported as `unsupported media type`.
- Deliver audio only when `StrandsAgentConfig.audio_input_supported` is `True`. It defaults to `False`: the adapter does not infer audio support from the provider class, since a Bedrock model id without audio input rejects the request at the service. Omitting the flag leaves audio disabled, and the attachment is reported in `MediaDropped` with the reason `configured model does not support audio input`, before a URL source is fetched and before anything reaches session history, on the live turn and on replayed history alike. A text turn with a dropped clip still completes, and an audio-only turn ends with `MEDIA_RESOLUTION_FAILED` without saving a turn.
- Count delivered audio in `MediaDropped.delivered`.
- Keep the client's original attachment filenames (`metadata.filename` or `metadata.fileName`) in native persistence: the user message records each named image, document, video and delivered audio block under `metadata.custom["ag-ui"]["attachments"]`, which Strands stores with the message and keeps out of provider requests. The model-visible document name stays neutral.

## 1.2.1 — 2026-12-30

- Run now finishes without calling the model when rebuilt history ends on the assistant's own text, which some models reject.
- Tool calls without a later result are now omitted from the replayed history (no session manager); the model is called on the rest and may reissue the call.
- Calls with results, approval/interrupt resumes, and client-answered tools are unchanged.
- Updated vulnerable dependencies in Python lockfiles.
- Documentation example routes now use a trailing slash.

### Breaking changes

- Without a session manager, a tool call lacking a later result is dropped when rebuilding history for Strands; verify flows that relied on such open calls being replayed.

## 1.2.0 — 2026-12-08

- Added `StrandsHarnessAgent`, which builds one harness per thread via `create_harness` and serves it over AG-UI.
- Harness approval gate is exposed as a `tool_call` interrupt answered with `{approved}`; background task results are delivered.
- Context, state, and history replay work as for a plain agent.
- Interventions now gate only the harness's own tools; client-side tools are approved in the client.
- Tools the registry holds as the agent's own run server-side for the whole run, regardless of client declaration.
- Harness options now give each thread its own copy of messages.
- `shutdown()` waits for all in-flight runs without timeout, refusing new runs with `SHUTTING_DOWN`.
- Overlapping shutdown calls share one drain; a cancelled caller neither ends nor reopens admission.
- Threads whose frontend tool waits on the native checkpoint are not released by `thread_idle_timeout`.
- Idle agents close in their own task so a cancelled request does not leave others open.
- Refused client tool calls are answered correctly.

## 1.1.0 — 2026-12-01

- Enable OpenBot run guidance v1 by default in the stock Python chat. Set `AG_UI_RUN_GUIDANCE=false` to opt out. Custom adapters can opt in with `StrandsAgentConfig(run_guidance=True)`.
- Apply guidance from `RunAgentInput.context` on each run and continuation. Authorized callers receive the standing role and tool guidance as model instructions. Anonymous callers receive only the standing role as user text.
- Accept leading `standing-role:` and `granted-tools:` legacy system messages when reserved context is absent. If either reserved context entry is present, even if blank, context supplies the full guidance snapshot.
- Restore the original prompt and messages before saving session snapshots, including after an interrupted model stream, to keep run guidance out of session storage.

### Breaking changes

None.

## 1.0.4 — 2026-11-11

- Fixed run handling so each run is driven from a single task, allowing OpenTelemetry spans to detach correctly.
- Prevents OTel context token reset errors caused by spanning multiple contextvars Contexts.

### Breaking changes

None.

## 1.0.3 — 2026-11-09

- Add `StrandsAgentConfig.subagent_visibility` (`inline` default, `attributed`, `hidden`) controlling AG-UI subagent events for agents-as-tools.
- With `attributed`, sub-agents emit `SUBAGENT_STARTED`/`SUBAGENT_FINISHED`/`SUBAGENT_ERROR` and carry `subagentRunId` on text, reasoning, and tool calls.
- Allow opting out of forced A2UI tool choice; preserve forced choice for null config.
- Fix closing of nested subagents and open inner tool calls at every depth.
- Tighten subagent snapshot ownership so parallel sub-agents each follow their own snapshot and a sibling interrupt no longer loses finished history.
- Pin openai below 3 in Python examples to keep the citations demo working.

### Breaking changes

None.

## 1.0.2 — 2026-10-15

- Preserve resume hooks and replace existing client results during resume.
- Deduplicate backend results on native resume.

### Breaking changes

None.

## 1.0.1 — 2026-10-12

- Reject reused template pinning state to prevent stale state carrying over.
- Reject reused template managers and document summarizer factories.
- Isolate Python conversation managers across threads to avoid cross-thread state leakage.
- Removed the examples' `sys.path` override so the adapter resolves from the installed package.

### Breaking changes

- Conversation managers and template managers/summarizer factories are now isolated per thread and reject reuse; re-verify setups that shared these across threads or runs.

## 1.0.0 — 2026-10-09

- Audio attachments now delivered as native Strands audio blocks on strands-agents 1.53.0+, persisting byte-for-byte across session managers; dropped audio reported via MediaDropped on older SDKs.
- Audio input is opt-in: only delivered to BedrockModel/LlamaCppModel or when `StrandsAgentConfig.audio_input_supported=True`; otherwise the clip is skipped instead of failing later turns.
- Original client filenames now kept for audio attachments and in native session storage, matching image, document, and video.
- Tool results carrying media now replay as media rather than text; blocks are held to formats Strands accepts.
- Replayed media blocks validated against supported formats; mismatched or mis-spelled formats (e.g. "PNG", "tiff") are skipped instead of becoming invalid native blocks.
- Tool result content now keeps only blocks a tool result can carry, dropping unsupported audio/video arms.
- `RunStartedEvent` now carries `protocol_version=PROTOCOL_VERSION`.
- Fixed per-thread agents being pinned to the template's model via Strands' `aux_model` fallback property.

### Breaking changes

- Requires ag-ui-protocol >=1.0.0; binary input parts are rejected at `RunAgentInput` validation, so only media parts reach the converter.
- `StrandsAgentConfig.audio_input_supported` is now a bool defaulting to `False`; model-class auto-detection is removed. Enable explicitly for models that accept audio.
- Audio is no longer delivered to providers whose formatters cannot carry it unless the model is Bedrock/LlamaCpp or the flag is set.

## 0.4.1 — 2026-09-23

- Reconcile frontend tool results into snapshot sessions: native `toolResult` is now updated instead of leaving a "Forwarded to client" placeholder and sending a synthetic user message.
- Recognize `SnapshotSessionManager` during reconciliation, in addition to repository-backed managers.
- Drop the pre-1.55 inner run-loop close that could save transient context, swallow save failures, and read a private SDK frame local; strands-agents 1.55+ recommended.
- Respect the manager's `save_latest_on` setting during snapshot reconciliation.
- Adopt @ag-ui/core/schemas validators and the 1.0 model part renames; flatten tool result content to text and drop file sources with a warning rather than forwarding a provider handle.

### Breaking changes

- Message part handling follows the 1.0 model: renamed parts, tool result content flattened to text, and file sources dropped with a warning instead of sending a provider handle.
- Below strands-agents 1.55 a halted turn's snapshot is saved late; 1.55+ recommended and some restart-dependent snapshot tests skip on older versions.

## 0.4.0 — 2026-09-11

- Report provider token usage on `RUN_FINISHED.usage` and `RUN_ERROR.usage`, accumulated per (provider, model); labels `OpenAIResponsesModel` as `openai`.
- Surface model citations on the annotated assistant message under a top-level `citations` metadata key; carried through chunk mode.
- Add `template_tools_provider`/`templateToolsProvider` to `StrandsAgentConfig` to filter template agent tools per request.
- Add per-thread agent config route; forward plugins per-thread; report uncarried settings per field; carry newer-SDK constructor fields.
- Drive multi-agent orchestrators (Graph/Swarm) from the Python bridge; `agent` now accepts a callable invoked per run for isolation.
- Delegate frontend waits to native interrupts by default; report the pause; make retries idempotent.
- Surface `RunAgentInput.context` to the model as a separate leading user message.
- Refuse a second concurrent run per thread with `RUN_ERROR { code: "THREAD_BUSY" }` on the Python single-agent path.
- Emit `RUN_ERROR CONTINUATION_TOOL_NAME_UNRESOLVED` when a continuation tool result cannot be named; fail closed instead of empty prompt.
- Emit `hook_error` CustomEvent when a developer callback throws.
- Validate URL sources before server-side fetch: restrict schemes to http/https, refuse redirect downgrades, prevent DNS rebinding, apply byte/timeout ceilings across redirect hops.
- Harden HTTP endpoints: strict JSON content-type validation, auth hook, CORS opt-out; apply dojo CORS allowlist to mounted demos.
- Preserve attachments, multi-block and non-text tool results; report media drops.
- Fix text/tool-call wire ordering so text is closed before a tool call opens.
- Read parked tool batch across Strands 1.54 and 1.55+ checkpoint shapes.
- Unify terminal error codes, message text, resume contract, and events across Python and TypeScript bridges.
- Emit RAW events for unmapped stream events; forward inner agent events; sanitize RAW payloads.
- Report force stops as run errors with the actual reason; emit error message on force_stop with no content.
- Exclude template-bound management tools from forwarding.

### Breaking changes

- CORS: an empty allow-list now denies all origins on the TypeScript side instead of defaulting to wildcard; choose an explicit policy.
- URL fetch now refuses schemes outside http/https at construction and enforces byte/timeout ceilings across redirect hops.
- Frontend waits now use native interrupts by default; absence of `ToolBehavior(continue_after_frontend_call=False)` no longer selects the legacy placeholder-and-halt path.
- Terminal `RUN_ERROR` codes and message text changed to a unified set; clients matching codes/messages literally must re-verify.
- Concurrent second run on one thread now rejected with `RUN_ERROR { code: "THREAD_BUSY" }` on the Python single-agent path.
- `RUN_FINISHED`/`RUN_ERROR` now carry `usage` and `outcome`; clients must tolerate these fields.
- Citations now ride assistant message metadata rather than only the RAW fallback.
- Content-type validation on HTTP endpoints is now strict JSON.
