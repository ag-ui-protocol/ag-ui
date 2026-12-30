# @ag-ui/copilot-sdk

Implementation of the AG-UI protocol for the native GitHub Copilot SDK (TypeScript).

## Installation

```bash
pnpm add @ag-ui/copilot-sdk
```

## Usage

`CopilotAgent` is an `AbstractAgent` from `@ag-ui/client`, so it plugs into any
AG-UI host:

```ts
import { CopilotClient } from "@microsoft/copilot-sdk";
import { CopilotAgent } from "@ag-ui/copilot-sdk";

const client = new CopilotClient({ mode: "empty" });
await client.start();

const agent = new CopilotAgent({ client, model: "gpt-5.4-mini" });
agent.run(input).subscribe({ next: (event) => res.write(encoder.encode(event)) });
```

Register and reuse a long-lived `CopilotAgent` when hosting directly in CopilotKit.
Per-request `clone()` instances share its native sessions and pending tool calls,
while separately constructed agents remain independent. At host shutdown, stop
admitting runs and drain active ones, then await `close()` before stopping the
client; never call it after each request. Closing any clone closes the family's
sessions and deletes their native history, best effort.
Sessions and pending calls remain process-local; cloning does not provide recovery
after a restart or continuation on another server process.

## Features

- **One native session per thread** — reused across runs, so the model keeps its turn context
- **Frontend tool handoff** — suspended tool calls are resolved through the original pending RPC, not replayed as text (see the [integration README](../README.md))
- **Tool errors** — a `role: "tool"` message carrying `error` is forwarded to the model as a failure result
- **Context injection** — `RunAgentInput.context` and `state` are injected into the prompt preamble
- **BYOK provider** — set `OPENAI_BASE_URL` / `OPENAI_API_KEY` to use any OpenAI-compatible endpoint

## Configuration

| Option | Default | Purpose |
|--------|---------|---------|
| `client` | — | Copilot SDK client |
| `model` | `gpt-5.4-mini` | Explicit model takes precedence over the BYOK fallback `OPENAI_CHAT_MODEL_ID` |
| `instructions` | — | Appended to the system message; cannot be combined with `sessionConfig.systemMessage` |
| `tools` | `[]` | Server-side tools the model may call directly |
| `sessionConfig` | `{}` | Native v2 options; the adapter owns the session id, event stream and tool registration |
| `callerKey` | — | Trusted caller identity for session isolation |
| `skipFrontendPermission` | `false` | Bypass native checks only for trusted frontend tools |
| `predictState` | — | `[{state_key, tool, tool_argument}]` emitted as `CUSTOM PredictState` |
| `interrupts` | `{}` | Maps a handler-less tool's browser answer into the original pending RPC result |
| `runTimeoutMs` | `120000` | Wall-clock budget per run; on expiry the native work is abandoned and the run ends with `RUN_ERROR` |
| `maxPendingTools` | `32` | Bounds the in-process pending-tool registry |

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
and `setState(snapshot)`. Set `skipPermission: true` only for tools the application
explicitly authorizes (such as these safe sample tools). Configure native
specialists with `sessionConfig.agents.definitions`. Configure
`sessionConfig.permissions.onRequest` for native approvals; without it the SDK
denies requests that require permission. Unsupported media retains a
text placeholder and logs a warning.

For the repository's pinned aimock, set `OPENAI_BASE_URL=http://localhost:5555/v1`,
`OPENAI_API_KEY=sk-mock`, and `OPENAI_CHAT_MODEL_ID=gpt-4o`. Without BYOK the
SDK uses the logged-in Copilot account. Pending calls remain process-local.

```bash
pnpm nx run @ag-ui/copilot-sdk:build-example
node dist-example/server.js   # port 8032
```

The unauthenticated demo binds to `127.0.0.1` and can use your signed-in
account. Set `HOST=0.0.0.0` only behind authentication. Check thread ownership
and use `agent.clone(userId)` per request or `agent.run(input, userId)` with
a server-derived identity. Unkeyed requests share a namespace.
The server rejects bodies over 8 MiB with HTTP 413. The adapter also limits
serialized runs to 8 MiB. At 32 threads, only idle threads can be evicted.
If all are running or awaiting input, new threads get `RUN_ERROR` and existing
threads can still resume. Eviction and `close()` clear replay state and delete
native history on a best-effort basis.

## Tests

```bash
pnpm nx run @ag-ui/copilot-sdk:test
```

The tests drive the agent with a scripted fake client: no native runtime, no
model, no network.
