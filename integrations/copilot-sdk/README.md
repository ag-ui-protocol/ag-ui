# AG-UI ⨯ GitHub Copilot SDK

Implementation of the [AG-UI protocol](https://docs.ag-ui.com) for the native
[GitHub Copilot SDK](https://www.npmjs.com/package/@microsoft/copilot-sdk), in
Python and TypeScript.

| SDK | Package | Port |
|-----|---------|------|
| Python | [`python/`](./python) — `ag_ui_copilot_sdk` | 8034 |
| TypeScript | [`typescript/`](./typescript) — `@ag-ui/copilot-sdk` | 8032 |

Both expose the same surface: one native Copilot session per AG-UI thread, with
`agent.run(input)` streaming AG-UI events.

## Frontend tools and the pending-tool mechanism

This is the piece worth understanding. A tool registered with the Copilot SDK
**without a handler** is not executed by the runtime — the call is suspended and
surfaced as an `external_tool.requested` event carrying a native `requestId`.

That maps onto AG-UI's browser-executed tools as follows:

1. The model calls a frontend tool. The adapter emits `TOOL_CALL_START` /
   `TOOL_CALL_ARGS` / `TOOL_CALL_END` and then `RUN_FINISHED`, leaving the
   native call suspended.
2. The browser executes the tool and sends the next `RunAgentInput`, which
   carries a `role: "tool"` message.
3. The adapter resolves the **original** suspended RPC with
   `session.rpc.tools.handlePendingToolCall({ requestId, result })`
   (`handle_pending_tool_call` in Python). The result is never re-prompted as
   user text, so the model continues the same turn.

The native `requestId` and the AG-UI `toolCallId` are distinct identifiers; the
adapter keeps the mapping between them.

**Known limitation:** that mapping lives in an in-process registry. A server
restart between the handoff and the browser's answer drops the suspended call,
and the affected run ends with `RUN_ERROR`. There is no durable recovery.

## Model access

By default the SDK uses the machine's logged-in Copilot account. Set
`OPENAI_BASE_URL` (and `OPENAI_API_KEY`) to route inference at any
OpenAI-compatible endpoint through the SDK's BYOK provider instead — this is how
the Dojo e2e suites drive both servers against the repository's pinned mock model
server. An explicit model wins over `OPENAI_CHAT_MODEL_ID`. Setting both
`instructions` and a native system message is an error.

Each adapter accepts up to 8 MiB of serialized run input and retains at most
32 threads per agent. At capacity, only idle threads are evicted. If all threads
are running or awaiting input, new threads get `RUN_ERROR` until a slot is
available. Existing threads can still resume. Eviction and `close()` discard replay state and attempt
to delete native history. Reusing the id starts a new conversation. A failed
run instead keeps its replay state so a retry can resume the native session.

## Dojo

Both languages expose the same feature routes:

| Feature | Protocol path |
|---------|---------------|
| `agentic_chat` | Text streaming and frontend tools |
| `backend_tool_rendering` | Backend `get_weather` tool (sample weather data) |
| `human_in_the_loop` | Pending `generate_task_steps` frontend call |
| `tool_based_generative_ui` | Frontend `generate_haiku` rendering |
| `shared_state` | `generate_recipe` commits `STATE_SNAPSHOT` |
| `agentic_generative_ui` | Streamed steps and committed progress snapshots |
| `predictive_state_updates` | `PredictState` mirrors `write_document` arguments |
| `agentic_chat_reasoning` | Native reasoning deltas |
| `agentic_chat_multimodal` | Inline image/blob attachments |
| `subgraphs` | Native specialist agents and travel selections |
| `interrupt` | Suspended `schedule_meeting` with a time picker |
| `deepagents_subagents` | Native research subagent with human approval |

Tool arguments stream as `TOOL_CALL_ARGS`; providers without deltas fall back to
one complete argument chunk. `PredictState` delegates partial-JSON handling to
CopilotKit. Tool handlers commit complete state with `setState` / `set_state`.
Subagent lifecycle and message attribution come from native SDK events, not
synthetic activity snapshots. Reasoning and image support depend on the provider.

The examples bind to `127.0.0.1` without authentication. Set `HOST=0.0.0.0`
only behind an authenticated boundary. Check thread ownership and pass a
server-derived caller key (`agent.run(input, userId)` in TypeScript or
`agent.run(input_data, caller_key=user_id)` in Python). Without a key, all
requests share one namespace. The demos explicitly opt out of native permissions
for sample tools; application tools keep the SDK's checks by default.

```bash
node apps/dojo/scripts/run-dojo-everything.js --only dojo,copilot-sdk-python
node apps/dojo/scripts/run-dojo-everything.js --only dojo,copilot-sdk-typescript
```

Browser specs live in `apps/dojo/e2e/tests/copilotSdkTests`. Set
`PLAYWRIGHT_SUITE` to either integration id; optional `DOJO_SCREENSHOT_DIR`
captures each feature after its test. Keep that directory outside the repository.
