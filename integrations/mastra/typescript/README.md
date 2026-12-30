# @ag-ui/mastra

Implementation of the AG-UI protocol for Mastra.

Connects Mastra agents (local and remote) to frontend applications via the AG-UI protocol. Supports streaming responses, memory management, and tool execution.

## Installation

Install the `@ag-ui/mastra` package:

```bash
# npm
npm install @ag-ui/mastra
# pnpm
pnpm add @ag-ui/mastra
# yarn
yarn add @ag-ui/mastra
```

Install the required peer dependencies:

```bash
npm install @mastra/core @ag-ui/core @ag-ui/client
```

Remote agents (`MastraAgent.getRemoteAgents`) take a `MastraClient`, so they
also need `@mastra/client-js`. Install it only when you connect to remote
agents: local agents don't use it.

```bash
npm install @mastra/client-js
```

The type declarations of `@ag-ui/mastra` still import `MastraClient` from
`@mastra/client-js`. TypeScript projects that don't install it need
`"skipLibCheck": true` in their `tsconfig.json`.

The optional CopilotKit integration exports `registerCopilotKit`. Import it
from the entry point for your CopilotKit version, and install its peer
dependency only when you use it. The route options are the same in both; the
runtime options are the `CopilotRuntime` options of that CopilotKit version.

| CopilotKit | Entry point                  | Peer dependency                         |
| ---------- | ---------------------------- | --------------------------------------- |
| 1.x        | `@ag-ui/mastra/copilotkit`   | `@copilotkit/runtime` `^1.76.0`         |
| 2.x        | `@ag-ui/mastra/copilotkit-2` | `@copilotkit/runtime` `>=2.0.0-rc.0 <3` |

CopilotKit 1.76.0 is the first 1.x release with AG-UI 1.0 agent types and
protocol. The runtime and shared development dependencies use 1.76.0, so the
integration tests exercise that baseline. A 2.x development copy types the 2.x
entry point.

```bash
# CopilotKit 1.x
npm install @copilotkit/runtime@^1.76.0
# CopilotKit 2.x
npm install @copilotkit/runtime@next
```

## Usage

```ts
import { MastraAgent } from "@ag-ui/mastra";
import { mastra } from "./mastra"; // Your Mastra instance

// Create an AG-UI compatible agent
const agent = new MastraAgent({
  agent: mastra.getAgent("weather-agent"),
  resourceId: "user-123",
});

// Run with streaming
const result = await agent.runAgent({
  messages: [{ role: "user", content: "What's the weather like?" }],
});
```

## Features

- **Local & remote agents** – Works with in-process and network Mastra agents
- **Memory integration** – Automatic thread and working memory management
- **Tool streaming** – Real-time tool call execution and results
- **State management** – Bidirectional state synchronization
- **Human-in-the-loop** – Mastra tool suspend/resume bridged to AG-UI interrupts

## Interrupts (tool suspend/resume)

When a Mastra tool suspends, the bridge ends the run with
`RunFinishedEvent.outcome = { type: "interrupt", interrupts }`. Each suspend maps
to an `Interrupt` (`reason`, `toolCallId`, `responseSchema` parsed from
`resumeSchema`, and `message` when the suspend payload has a string `message`);
the Mastra payload (`toolName`, `suspendPayload`, `args`, `resumeSchema` and the
snapshot-keying `runId`) lives under `metadata.mastra`. Its `id` is
`` `${runId}::${toolCallId}` ``, with a unique `` `::${pauseId}` `` added for
local agents: a client only round-trips `interruptId` on resume, so what the
resume needs is encoded into the id. Send it back unchanged.

A run reports at most one interrupt, because a resume can continue only one
suspended call. Mastra runs suspendable and approval-gated tools one at a time,
so a later call pauses on the resumed run instead. If a stream still pauses a
second call, the bridge logs a warning and leaves it out of the outcome.

Resume with one `RunAgentInput.resume` entry for that id. A `resolved` entry
passes its `payload` to Mastra's `resumeStream`; a `cancelled` entry ends the
run without resuming. This needs a client that reads the
interrupt outcome and sends `RunAgentInput.resume`, such as CopilotKit
`>= 1.76.0`.

For local agents, an entry that doesn't match the pending interrupt of that
thread and resource ends the run with `MASTRA_INTERRUPT_NOT_PENDING`. Requests
for one thread should go to one server process at a time.

For a suspended tool, a `cancelled` entry ends the run without resuming the
tool. The pause stays in Mastra: while it is pending, a later `resolved` entry
for the same interrupt id can still continue the tool. Cancelling a tool
approval instead closes that approval.

For a registered local agent, the bridge waits up to two seconds for the
suspension to appear in storage. If none appears, for example because the call
is already over, the cancellation finishes the run normally.

Durable agents pause and resume the same way. They need a `@mastra/core` version
whose durable agents support `closeOnSuspend` and `resumeStream()`; 1.91.0 does,
1.47.0 does not.

A local agent that isn't registered on a `Mastra` instance must pause and resume
in the same process and on the same agent object, because its paused runs are
kept in memory. Register it on an instance with shared storage to resume from
another process.

Remote interrupt and approval support requires an agent handle with a callable
`resumeStream`. Older `@mastra/client-js` versions remain supported for ordinary
streaming, but `getCapabilities().humanInTheLoop` reports `supported`,
`interrupts`, and `approvals` as `false` when that method is unavailable.
Attempting to resume through such a handle reports an upgrade error.

## Tool approval

Mastra's native approval gate is bridged to AG-UI interrupts. Mark a tool with
`requireApproval: true`, or set `requireToolApproval: true` in the agent's
`defaultOptions` to gate every tool:

```ts
const recordExpense = createTool({
  id: "record-expense",
  inputSchema: z.object({ amount: z.number() }),
  requireApproval: true,
  execute: async ({ amount }) => ({ recorded: true, amount }),
});
```

Mastra pauses the call before `execute` runs and streams `tool-call-approval`.
The bridge holds back that tool call and ends the run with an interrupt whose
`reason` is `mastra:tool_approval`, with the call's `toolCallId`,
`responseSchema` (Mastra's `{ approved: boolean }` schema), and `toolName`,
`args` and the snapshot `runId` under `metadata.mastra`. Its `id` is
`mastra-approval::` followed by the id described above, and
`metadata.mastra.type` is `mastra_tool_approval`.

**Storage.** The paused call lives in Mastra's workflow snapshot until the user
decides, and the resume run loads it from storage. Configure persistent storage
on the Mastra instance, and give the agent `Memory` backed by a persistent store
so the thread keeps the settled tool call. For remote agents this is the
server's storage. Don't use an in-memory libsql URL (`:memory:`): with pooled
connections each connection gets its own empty database, so the snapshot is
missing on resume. Use a file URL such as `file:./mastra.db` instead.

**Approval UI.** With CopilotKit v2, render Approve and Reject from
`useInterrupt`, and have both call `resolve`. `event.value` is the `Interrupt`.

```tsx
useInterrupt({
  agentId: "tool_approval",
  renderInChat: true,
  enabled: (event) =>
    (event.value as Interrupt)?.reason === "mastra:tool_approval",
  render: ({ resolve }) => (
    <ApprovalCard
      onApprove={() => resolve({ approved: true })}
      onReject={() => resolve({ approved: false })}
    />
  ),
});
```

Reject with `resolve({ approved: false })` or `cancel()`.

**Resume.** Send one entry for the interrupt `id`:

- `{ status: "resolved", payload: { approved: true } }` approves (so does
  `payload: true`).
- `{ status: "resolved", payload: { approved: false } }` declines.
- `{ status: "cancelled" }` declines, whatever payload it carries.
- Any other resolved payload (none, `null`, `{}`, `{ approve: true }`,
  `{ approved: "yes" }`, a string) fails the run with a `RUN_ERROR` coded
  `MASTRA_INVALID_TOOL_APPROVAL`. Mastra is not called, so the approval stays
  pending and can still be answered.

The bridge then completes the original call, keyed by the snapshot `runId` and `toolCallId`: local agents
call Mastra's `approveToolCall` or `declineToolCall`, and remote agents call
`resumeStream({ approved })`, which is what those calls do on the server. The
resumed run streams the original call with its result: the tool's output when
approved, or the decline reason when declined, without running the tool.

## How a run ends

- A run stopped on purpose (`abortRun()`, the remote handle's own
  `ClientOptions.abortSignal`, or Mastra's own `abort`) closes what it opened and
  ends with `RUN_FINISHED` carrying `outcome: { type: "cancelled" }`. A run whose
  subscriber unsubscribed is abandoned and sends nothing more.
- A run that stops on frontend tool calls it left unanswered finishes as success
  and names them in `outcome.pendingToolCallIds`. Any other call the run left
  without a result (a server call, a backgrounded one, the A2UI render
  subagent's) gets a placeholder `TOOL_CALL_RESULT` first, so a consumer that
  derives the pending calls from the stream sees only the frontend ones.
- When Mastra reported why the run ended (its finish reason: `stop`, `length`,
  `tool-calls`, ...), `RUN_FINISHED` carries it unchanged as
  `metadata.mastra.finishReason`, so a client can tell a turn cut off by the
  step limit or the length limit from a finished answer. A cancelled run
  carries none.
- `RUN_STARTED` declares the AG-UI `protocolVersion` the bridge speaks, and
  `getCapabilities()` returns the adapter's AG-UI capabilities declaration.

## Sub-agents

A Mastra supervisor delegates to its sub-agents (`agents: { … }`) through
`agent-<name>` tool calls. Two options choose what the client sees of a
delegation:

```ts
new MastraAgent({
  agent: supervisor,
  resourceId: "user-123",
  subagentVisibility: "attributed", // default "hidden"
  subagentToolResults: "omit", // default "full"
});
```

- `subagentVisibility: "hidden"` (the default) keeps the bridge as it was: the
  client sees the delegating tool call and its result, and nothing of the
  sub-agent's own stream.
- `subagentVisibility: "attributed"` makes each delegation an AG-UI subagent
  invocation: `SUBAGENT_STARTED`, then the sub-agent's text, reasoning and tool
  calls streamed live and tagged with its `subagentRunId`, then
  `SUBAGENT_FINISHED` or `SUBAGENT_ERROR`. A nested delegation's
  `subagentRunId` is its parent's followed by its own call id (`D1/d9`), so the
  run that resumes a suspended invocation announces the same id again. Needs an
  AG-UI 1.0 client.
- `subagentToolResults: "omit"` sends an attributed sub-agent's own tool
  results empty (a failed call keeps its error), to keep large results off the
  wire. The delegation's own result, which the supervisor's model reads, is
  never omitted.
- A sub-agent that fails ends with `SUBAGENT_ERROR` and the code
  `MASTRA_SUBAGENT_ERROR` (its model or a tool failed), `MASTRA_TRIPWIRE` (a
  processor blocked it) or `CANCELLED` (the run stopped first), with a message
  and never a stack. Only its invocation ends: the supervisor gets the
  delegation's result and the run goes on.
- `getCapabilities()` of a local supervisor in `"attributed"` mode declares
  `multiAgent` with its sub-agents and their descriptions.
- `RUN_FINISHED` usage includes every sub-agent's model calls in either
  visibility, one entry per provider and model. A local supervisor's sub-agents
  are labelled with their own models; a remote one's stay unlabelled, as its own
  usage does. Mastra forwards none of a sub-agent's usage while it is paused,
  so the run that resumes it counts the sub-agent's calls from before the pause
  too: each of them is counted once across the two runs.

A sub-agent's `data-*` parts, workflows used as tools and `agent.network()` are
not attributed.

## Reasoning and tool results

- A reasoning span's provider artefacts (an Anthropic thinking signature or
  redacted block, an OpenAI reasoning item id and encrypted content) are sent as
  `REASONING_ENCRYPTED_VALUE` for the reasoning message. When that message comes
  back in the run input, directly ahead of its assistant message, the bridge
  hands the reasoning back to Mastra with those artefacts.
- A tool whose `toModelOutput` returns the content form (`{ type: "content" }`)
  reports its result as AG-UI content parts in `TOOL_CALL_RESULT`; any other
  result is the JSON string it always was.
- A tool message given as content parts (a frontend tool's answer, or a server
  tool's result the client sends back on a later turn) keeps its text as the
  raw result and hands Mastra its parts as the tool's model output:
  - text is a `text` item, and `data` bytes are `media` with their mimeType. A
    `data` source without a string value or a mimeType is dropped with a
    warning.
  - a URL is never sent as `media`: an image URL (an `image/*` mimeType, or an
    image part with none) is `image-url`, any other is `file-url`, and a
    `data:` URI is read as the bytes it holds.
  - a provider file handle is `file-id` or `image-file-id`.
- Whether the model then sees an item is up to Mastra and the provider, not the
  bridge. Mastra's model router (`model: "openai/gpt-4.1-mini"` and the like)
  drops `media` items in a tool result, so base64 images and documents do not
  reach those models, on the first turn as well. Of the providers tested, none
  renders a provider file id in a tool result, `@ai-sdk/anthropic` 2 (AI SDK
  v5) has no URL form for tool output, and `@ai-sdk/openai` 3 drops `file-url`
  there.
- Only the content form is replayed: for a tool whose `toModelOutput` returns
  text or json, a later turn gives the model the raw result instead.
- Provider file handles (the `file` source) on user messages are dropped with a
  warning: Mastra has no input channel for a provider file id.

## To run the example server in the dojo

```bash
cd integrations/mastra/typescript/examples
pnpm install
pnpm run dev
```

## Per-run guidance

A configured receiver declares `custom["openbot.runGuidance"] = { version: 1 }`
in its AG-UI capabilities. It reads the current run's `RunAgentInput.context`
entries named `OpenBot standing role` and `OpenBot granted tools guidance`.
The processor adds both to the provider's system instructions for an authorized
caller. For an ordinary caller, it adds only the role as user task context.
Guidance applies to each model call and stays out of conversation history.
Send the current entries again on hand-back or resume. Omit an entry to clear
it. Repeated reserved descriptions are ignored and logged once per run by name.

In-process agents enable the receiver by default on supported Mastra cores.
The default applies the role as ordinary task context. To authorize system
guidance, set `runGuidance: { trusted }` in the `MastraAgent` constructor or a
local agent factory using your server's authentication result or explicitly
trusted ingress. For `registerCopilotKit`, provide
`runGuidance: { isTrusted: (context) => … }` to authorize the agents the route
builds. Set `runGuidance: false` to keep your existing context handling.
Use `runGuidance: { enabled: false, isTrusted }` to keep a CopilotKit route's
authorization hook active while disabling guidance.
If your app serves an agent over AG-UI HTTP, return the bridge's
`getCapabilities()` JSON at `GET <endpoint>/capabilities` under the same
authentication as the run endpoint.

For a native Mastra server, add `mastraRunGuidanceProcessor` to the agent's
`inputProcessors` before any provider response-cache processor. On the server,
call `withMastraRunGuidanceAuthority(trusted, next, body?.requestContext)`
after authenticating the request. Pass the current request body's context so
a native resume clears guidance when the request omits it. Mount
`registerMastraRunGuidanceCapabilities(agentId)` with the same authentication
and authorization as the native run routes. Import all three
from `@ag-ui/mastra/run-guidance`. The remote bridge looks up the declaration
at `GET /<encoded agentId>/capabilities` relative to the configured Mastra
client base URL, using its native credentials and fetch implementation.
`getRemoteAgents({ …, runGuidance: false })` skips discovery for that client.
Mastra versions without the provider-request hook omit the declaration.

The native example enables the receiver and publishes this capability for
`agentic_chat` by default.

- Set `AG_UI_GUIDANCE_TOKEN` to require a matching `Authorization: Bearer …`
  header for native runs and discovery.
- Set `AG_UI_TRUSTED_INGRESS=true` when deployment access controls restrict
  both routes to authorized application backends.
- The example uses ordinary guidance when neither authentication setting is
  present.
- Set `AG_UI_RUN_GUIDANCE=false` to disable native guidance while retaining the
  configured authentication.

### Public and keyless private instances

Run the native example twice when one deployment needs both public ordinary
guidance and keyless trusted guidance for a backend.

- Configure public proxies to use port `4111` as their sole Mastra upstream.
  Block `/api/memory` and its subpaths at the proxy unless the server uses
  `server.auth` with `mapUserToResourceId` to scope memory access to the
  authenticated caller.
- Limit inbound access to the private instance on port `4112` to authorized
  application backends through a firewall, service ACL, or private network
  policy. Apply the rule to the entire listener, including capability discovery
  and memory routes. Apply these controls before starting the private process.
- Allow outbound access from both instances to their configured model provider
  and any external services their tools use.

Build once from the repository root with the workspace dependencies installed.

```bash
pnpm exec nx run example:build
```

Set these paths from the repository root in both launch shells. Supply the
configured model provider's environment to each process. The commands use
loopback by default. If the proxy or backend runs on a separate host, set
`MASTRA_HOST` in the corresponding launch shell to the interface that caller
can reach. Outside these commands, the example defaults to `0.0.0.0` when
`MASTRA_HOST` is unset.

```bash
mastra_entry="$(pwd -P)/integrations/mastra/typescript/examples/.mastra/output/index.mjs"
mastra_state="$HOME/.local/state/ag-ui-mastra"
mkdir -p "$mastra_state/public/run" "$mastra_state/private/run"
```

Start the public instance in one shell.

```bash
cd "$mastra_state/public/run" &&
  MASTRA_HOST="${MASTRA_HOST:-127.0.0.1}" PORT=4111 AG_UI_GUIDANCE_TOKEN= \
    AG_UI_TRUSTED_INGRESS=false AG_UI_RUN_GUIDANCE=true node "$mastra_entry"
```

Start the private instance in the other shell after applying its ingress rules.

```bash
cd "$mastra_state/private/run" &&
  MASTRA_HOST="${MASTRA_HOST:-127.0.0.1}" PORT=4112 AG_UI_GUIDANCE_TOKEN= \
    AG_UI_TRUSTED_INGRESS=true AG_UI_RUN_GUIDANCE=true node "$mastra_entry"
```

Point OpenBot's native Mastra connection at the private instance's base URL.
For the same-host setup above, use `http://127.0.0.1:4112`.
The public instance applies the standing role as user task context. The private
instance applies the standing role and granted tool guidance as instructions.
Each process opens its own `../mastra.db` relative to its working directory.
Keep conversations and suspended runs on the instance where they started.
