# @ag-ui/a2a

A TypeScript integration that connects AG-UI agents with remote services that expose the [A2A protocol](https://a2a-protocol.org/). It converts AG-UI conversations into A2A payloads, forwards them through the official `@a2a-js/sdk` (`^1.3.0`), and replays the responses back into AG-UI event streams.

> **Status:** Experimental. APIs may change while the integration stabilises.

## Supported A2A protocol versions

- **A2A Protocol v1.0** (primary, via `@a2a-js/sdk@^1.3.0` over JSON-RPC and HTTP+JSON/REST).
- **A2A Protocol v0.3** (enabled by default via `legacyCompat: true` when connecting by URL or using `createA2AClientFactory()`, including automatic Agent Card normalization, legacy JSON-RPC/REST transport dispatch, and `/.well-known/agent.json` 404 fallback).

Set `legacyCompat: false` if you only want strict v1.0 peers (non-v1.x interfaces advertised on hybrid cards are ignored before transport selection).

## Runtime requirements

- **Node.js `^20.19.0 || >=22.12.0`** (required by `@a2a-js/sdk@^1.3.0`, including CommonJS `require()` interop with ESM-only `jose`).
- **`@ag-ui/client >= 1.0.7`** (uses `fetchWithoutRedirects` by default so forwarded headers and prompts are never re-sent across HTTP redirects; configure the agent's final URL).
- Inline binary/media parts (`source.type === "data"`) rely on `globalThis.Buffer`, which `@a2a-js/sdk` uses to serialize raw `Part` bytes; browser or edge runtimes sending inline media must provide a `Buffer` polyfill.

## Features

- Message conversion helpers between AG-UI 1.0 and A2A v1.0 formats (user, assistant, tool, media/file, and data payloads).
- `A2AAgent` implementation that streams or performs blocking requests against A2A endpoints without mutating `globalThis.fetch`.
- Per-request `headers` forwarding (`agent.headers`, preserved per `clone()`), plus automatic `A2A-Extensions` / `X-A2A-Extensions` negotiation for the A2UI extension.
- Automatic fallback from streaming to blocking requests when an agent fails before streaming any chunks with a streaming-unsupported error (`UnsupportedOperationError`, JSON-RPC `-32004`/`-32601`, REST `404`/`405`/`501`, including wrapped `error.cause`). Non-compatibility errors (e.g. `401`, `500`, `-32000`, or non-SSE responses) fail directly without retrying.
- Event conversion utilities that surface A2A `StreamResponse` messages, task status updates, and tasks/artifacts as AG-UI events.
- `createA2AClientFactory()` helper preconfigured for A2A v1.0 + v0.3 compatibility.
- Helper tool schema (`send_message_to_a2a_agent`) for orchestration scenarios.

## Installation

Once dependencies are installed in the monorepo:

```bash
pnpm install
pnpm --filter @ag-ui/a2a build
```

## Quick start

### Option 1: Pass `agentUrl` (recommended)

`A2AAgent` resolves the Agent Card lazily on the first run using `createA2AClientFactory()` (v1.0 with v0.3 compatibility enabled by default):

```ts
import { A2AAgent } from "@ag-ui/a2a";

const agent = new A2AAgent({
  agentUrl: "https://my-a2a-agent",
  initialMessages: [
    { id: "user-1", role: "user", content: "Plan a team offsite" },
  ],
});

const { result, newMessages } = await agent.runAgent();
console.log(result);
console.log(newMessages);
```

### Option 2: Pass a pre-built `@a2a-js/sdk` `Client`

```ts
import { A2AAgent, createA2AClientFactory } from "@ag-ui/a2a";

const factory = createA2AClientFactory({ legacyCompat: true });
const client = await factory.createFromUrl("https://my-a2a-agent");

const agent = new A2AAgent({
  a2aClient: client,
  initialMessages: [
    { id: "user-1", role: "user", content: "Plan a team offsite" },
  ],
});

const { result, newMessages } = await agent.runAgent();
console.log(result);
console.log(newMessages);
```

## Configuration reference

| Option          | Description                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `agentUrl`      | Base URL of the remote A2A agent. Mutually exclusive with `a2aClient`; resolved lazily via `ClientFactory`.          |
| `a2aClient`     | Pre-configured `@a2a-js/sdk/client` `Client` instance. Mutually exclusive with `agentUrl`.                           |
| `headers`       | Optional per-agent / per-clone HTTP headers forwarded on every A2A request (e.g. `Authorization`).                   |
| `legacyCompat`  | Enable v0.3 peer compatibility when using `agentUrl` with the default factory (default: `true`; ignored if `clientFactory` is provided). |
| `cardPath`      | Optional custom Agent Card path when using `agentUrl` (default: `.well-known/agent-card.json` with `.well-known/agent.json` fallback in compat mode). |
| `clientFactory` | Optional custom `@a2a-js/sdk/client` `ClientFactory` used when resolving `agentUrl` (takes precedence over `legacyCompat` and `fetchHonorsManualRedirect`). |
| `fetchHonorsManualRedirect` | Opt in on React Native / `whatwg-fetch` runtimes once a redirect-safe `fetch` is provided. |

## Authentication & headers

Set `headers` in the `A2AAgent` constructor or on a per-request clone (`agent.headers`). Headers are passed per call via `@a2a-js/sdk`'s `RequestOptions.serviceParameters` so concurrent runs and clones never interfere with each other. If you also need authentication during Agent Card discovery, pass a custom `clientFactory` (or `createA2AClientFactory({ fetchImpl })`) or pre-built `a2aClient`.

## Utilities

- `createA2AClientFactory(options)` — builds a `@a2a-js/sdk/client` `ClientFactory` configured for A2A v1.0 with optional v0.3 compatibility.
- `convertAGUIMessagesToA2A(messages, options)` — reshapes AG-UI history into A2A v1.0 `Message` objects, forwarding user/assistant/tool turns and media/tool payloads.
- `convertA2AEventToAGUIEvents(event, options)` — maps an A2A v1.0 `StreamResponse` to AG-UI text, tool, A2UI activity, or raw events.
- `sendMessageToA2AAgentTool` — JSON schema describing a `send_message_to_a2a_agent` tool for orchestration agents.

## Testing

```bash
pnpm --filter @ag-ui/a2a test
```

The suite covers v1.0 conversion edge cases, streaming / blocking fallback, per-request header forwarding, concurrency safety, and end-to-end v1.0 + v0.3 wire compatibility.

## Release checklist

1. `pnpm --filter @ag-ui/a2a build`
2. `pnpm --filter @ag-ui/a2a test`
3. Update CHANGELOG / release notes.
4. Publish with `pnpm publish --filter @ag-ui/a2a`.
