# ag-ui-copilot-sdk

Implementation of the AG-UI protocol for the native GitHub Copilot SDK (Python).

## Installation

```bash
uv sync --extra server
```

## Usage

The agent owns the native SDK session lifecycle — just call `agent.run(input_data)`:

```python
from copilot import CopilotClient
from ag_ui_copilot_sdk import CopilotAgent, add_copilot_fastapi_endpoint

client = CopilotClient(mode="empty")
await client.start()

agent = CopilotAgent(client, name="agentic_chat", model="gpt-5.4-mini")
add_copilot_fastapi_endpoint(app=app, agent=agent, path="/agentic_chat")
```

`add_copilot_fastapi_endpoint` registers the agent route plus a health route at
`{path}/health` (`/agentic_chat/health` here, `/health` for the default `path="/"`),
and forwards extra keyword arguments to `app.post`.

At shutdown, stop admitting runs and drain active ones, then await `agent.close()`
before stopping the client. It closes the agent's sessions and deletes their native
history, best effort.

## Features

- **One native session per thread** — reused across runs, so the model keeps its turn context
- **Frontend tool handoff** — suspended tool calls are resolved through the original pending RPC, not replayed as text (see the [integration README](../README.md))
- **Tool errors** — a `role: "tool"` message carrying `error` is forwarded to the model as a failure result
- **Context injection** — `RunAgentInput.context` and `state` are injected into the prompt preamble
- **BYOK provider** — set `OPENAI_BASE_URL` / `OPENAI_API_KEY` to use any OpenAI-compatible endpoint

## Examples

| Route | Description |
|-------|-------------|
| `/agentic_chat` | Basic conversational assistant |
| `/backend_tool_rendering` | Sample weather tool |
| `/human_in_the_loop` | Frontend task approval |
| `/tool_based_generative_ui` | Haiku cards |
| `/shared_state` | Recipe snapshots |
| `/agentic_generative_ui` | Streamed steps and committed progress |
| `/predictive_state_updates` | Document edits with accept/reject |
| `/agentic_chat_reasoning` | Native reasoning stream |
| `/agentic_chat_multimodal` | Inline images as blob attachments |
| `/subgraphs` | Native travel specialist agents |
| `/interrupt` | Meeting-time selection suspends the tool |
| `/deepagents_subagents` | Research subagent with approval |

Server-side `AGUITool` handlers receive a `ToolContext` with `state`, `emit`,
and `set_state(snapshot)`. Set `skip_permission=True` only for tools the
application explicitly authorizes (such as these safe sample tools).
`predict_state=[{"state_key": ..., "tool": ..., "tool_argument": ...}]`
emits the CopilotKit prediction mapping; `interrupts` maps a handler-less tool's
browser answer into the original pending RPC result. Native specialists use
`session_options={"agents": {"definitions": [...]}}`. Configure native approvals
with `session_options={"permissions": {"on_request": handler}}`; otherwise the
SDK denies requests that require permission. Only set `skip_frontend_permission=True`
for trusted frontend tools. Unsupported media retains a text
placeholder and logs a warning.

For the repository's pinned aimock, set `OPENAI_BASE_URL=http://localhost:5555/v1`,
`OPENAI_API_KEY=sk-mock`, and `OPENAI_CHAT_MODEL_ID=gpt-4o`. Without BYOK the
SDK uses the logged-in Copilot account. Pending calls remain process-local.

```bash
cd integrations/copilot-sdk/python/examples
uv sync && uv run python server.py   # port 8034
```

The unauthenticated demo binds to `127.0.0.1` and can use your signed-in
account. Set `HOST=0.0.0.0` only behind authentication. Check thread ownership
and pass `caller_key=lambda request: request.state.user_id` to the endpoint
helper after authentication middleware sets that identity, or use
`agent.run(input_data, caller_key=user_id)`. Unkeyed requests share a namespace.
The adapter limits serialized runs to 8 MiB. At 32 threads, only idle threads
can be evicted. If all are running or awaiting input, new threads get `RUN_ERROR`
and existing threads can still resume. Eviction and `close()` clear replay
state and delete native history on a best-effort basis.

An explicit `model` wins over the BYOK fallback `OPENAI_CHAT_MODEL_ID`.
Use either `instructions` or `session_options["system_message"]`, not both.

## Tests

```bash
uv run pytest
uv run ruff check .
```

The tests drive the agent with a scripted fake client: no native runtime, no
model, no network.
