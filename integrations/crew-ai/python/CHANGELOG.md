# Changelog

## 1.2.0 — 2026-12-30

- Added `client_state_keys` endpoint option to explicitly list client-writable Flow state fields.
- Kept input wrappers written for earlier versions working.
- Updated vulnerable dependencies in the lockfiles. The supported `crewai` range is unchanged.

### Breaking changes

- Apps that pass their own forwarded properties into Flow state must list those fields in `client_state_keys`. Unlisted forwarded properties no longer reach Flow state, including `inputs` on the crew endpoint.
- When set, `client_state_keys` also limits which fields `state` can write, so include every shared field. Without the option, `state` works as before.

## 1.1.0 — 2026-12-01

- Add OpenBot run guidance v1 to the stock `agentic_chat` and `interrupt` CrewAI Flows. Trusted callers can supply standing role and granted-tool guidance through `RunAgentInput.context`, with a fallback to leading tagged system messages from older clients. Public callers can supply a standing role as user-level guidance.
- Remove stale guidance from restored flow state so that runs and continuations use the current request's guidance.
- Add generative UI demos for regular and conversational CrewAI Flows. The demo appends the application context from flow state to its system prompt.
- Preserve the `ag-ui-crewai` 1.0 call signature for `crewai_prepare_inputs` when run guidance is off, including for OpenBot's regular and conversational engines. If you wrap `crewai_prepare_inputs`, update your wrapper to accept and forward `**kwargs` to the adapter helper before enabling run guidance. Guidance-enabled runs pass `strip_leading_system=False`.

### Breaking changes

None.

## 1.0.0 — 2026-10-09

- Declares `protocol_version=PROTOCOL_VERSION` on every `RunStartedEvent`, including both StreamFrameTranslator sites and the legacy bus listener.
- Adapter now sources validators from `@ag-ui/core/schemas`, follows part renames, flattens tool result content to text where needed, and drops file sources with a warning instead of sending provider handles.
- Resumed native sessions now require native frames and use unified streaming; teardown is bounded and cleanup is cancelled at its deadline.
- Removed the leftover `uvicorn<0.35.0` cap, allowing installation alongside packages needing uvicorn 0.35+ such as fastmcp 2.14 (floor remains 0.34.3).

### Breaking changes

- Requires `ag-ui-protocol>=1.0.0`; the protocol floor was raised to 1.0.
- `RUN_STARTED` events now include a `protocolVersion` field; consumers parsing these events should re-verify handling.
- Adapter validation moved to the 1.0 models with renamed parts; tool result content is flattened to text and unsupported file sources are dropped, changing emitted output.
- Resumed native sessions now require native frames.

## 0.3.1 — 2026-09-14

- `RunAgentInput.context` is now retained on `CopilotKitState`; previously Pydantic discarded it before `@start` ran.
- Endpoint helpers now forward FastAPI route kwargs (name, tags, summary, operation_id, dependencies, include_in_schema).
- Conversational runs whose stream carries no translatable frames now terminate with a proper terminal event instead of an empty HTTP 200.
- Abandoned conversational Flow workers are now bounded and contained after client disconnect, timeout, or cancellation.
- OpenAI Responses handling simplified to use the public `aresponses` entrypoint; fixes `output_item.done`.
- `pydantic` (v2, `<3`) is now a declared direct dependency.
- Ctrl-C now stops the dojo server instead of requiring SIGKILL.
- Dojo app is now built once per boot in the serving process.
- Removed the dead, fully commented-out `enterprise.py` module from published artifacts.
- Published distributions now include a Changelog URL in metadata.
- The `dev` console script is no longer published; run the dojo via the relocated examples project instead.
- The dojo server and demo flows moved into a separate examples project and are no longer shipped in the published package.
- `enterprise.py` removed from the package.
