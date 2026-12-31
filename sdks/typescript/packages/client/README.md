# @ag-ui/client

Client SDK for connecting to **Agent-User Interaction (AG-UI) Protocol** servers.

`@ag-ui/client` provides agent implementations that handle the full lifecycle of AG-UI communication: connecting to servers, processing streaming events, managing state mutations, and providing reactive subscriber hooks.

## Installation

```bash
npm install @ag-ui/client zod
pnpm add @ag-ui/client zod
yarn add @ag-ui/client zod
```

zod (3.25.18+ or 4.x) is a peer dependency. The client's enforcement stage
validates every event with the schemas on `@ag-ui/core/schemas`, using the zod
your application installs rather than a bundled copy.

## Features

- 🔗 **HTTP connectivity** – `HttpAgent` for direct server connections with SSE/protobuf support
- 🏗️ **Custom agents** – `AbstractAgent` base class for building your own transport layer
- 📡 **Event streaming** – Full AG-UI event processing with validation and transformation
- 🔄 **State management** – Automatic message/state tracking with reactive updates
- 🪝 **Subscriber system** – Middleware-style hooks for logging, persistence, and custom logic
- 🎯 **Middleware support** – Transform and filter events with function or class-based middleware

## Quick example

```ts
import { HttpAgent } from "@ag-ui/client";

const agent = new HttpAgent({
  url: "https://api.example.com/agent",
  headers: { Authorization: "Bearer token" },
});

const result = await agent.runAgent({
  messages: [{ role: "user", content: "Hello!" }],
});

console.log(result.newMessages);
```

## Enforcement limits

Every event an agent receives, and every input `HttpAgent` sends, is stripped and
validated against the protocol schemas. To keep that work bounded, the client
refuses a single event or input with more than 1,000,000 container entries (array
elements, object keys and record keys; opaque fields such as `state` are not
counted). The run fails with an `AGUIEnforcementLimitError` naming the path where
the limit was crossed.

```ts
// Raise the limit, or pass Infinity to disable it.
const agent = new HttpAgent({ url, maxEnforcedEntries: 5_000_000 });
```

The limit covers stripping and validation. Single linear passes that run before
them, such as parsing the transport stream, are not counted, and opaque fields
are not limited at all: a huge `state` passes enforcement and is cloned and
applied downstream at full cost.

## HTTP error response limits

For non-success HTTP responses, the client streams at most 64 KiB of body bytes
into a diagnostic preview before UTF-8 decoding. Once the budget is reached it
cancels the reader without waiting for another chunk or EOF. It omits any
incomplete UTF-8 character at the boundary. The payload remains a string with a
` [truncated]` suffix, including when the body is exactly 64 KiB.

For complete JSON bodies below the limit, the client parses `error.payload`
only when the `Content-Type` header includes `application/json`. Bodies with
`application/problem+json` remain strings. The HTTP status remains available
as `error.status`.

The body detail embedded in `error.message` is independently limited to 4,096
characters plus a truncation marker. Large error responses previously retained
in full are now previews. The byte budget bounds retained content. A single
chunk supplied by the underlying stream can already exceed that budget.

## Using Middleware

```ts
import { HttpAgent, FilterToolCallsMiddleware, RetryMiddleware } from "@ag-ui/client";

const agent = new HttpAgent({
  url: "https://api.example.com/agent",
});

// Add middleware to transform or filter events
agent.use(
  // Opt-in retries for transient network / 5xx / 429 failures.
  // Each retry resends the same run request with the same runId. The receiving
  // endpoint must be idempotent / replay-safe for that repeated POST; that is
  // separate from `retryAfterEvents`, which only controls whether events
  // already forwarded locally may be replayed to the subscriber.
  // By default a run is never retried once any event has been emitted, so a
  // partial stream cannot be duplicated. Pass `retryAfterEvents: true` only if
  // the caller can tolerate a replayed stream (the failed attempt is closed
  // with RUN_ERROR so runAgent() lifecycle verification accepts the next
  // RUN_STARTED). abortRun() during backoff cancels the pending retry.
  new RetryMiddleware({ maxRetries: 3 }),

  // Function middleware for logging
  (input, next) => {
    console.log("Starting run:", input.runId);
    return next.run(input);
  },

  // Class middleware for filtering tool calls
  new FilterToolCallsMiddleware({
    allowedToolCalls: ["search", "calculate"],
  }),
);

await agent.runAgent();
```

## Folding external event streams

When events arrive outside an HTTP request/response run — for example over a
pub/sub channel, WebSocket, or multi-step backend pipeline that may retry runs,
reconnect mid-stream, or emit events after `RUN_FINISHED` — use `foldEvents`:

Browser-only example:

```ts
const controller = new AbortController();
const onUnload = () => controller.abort();
// Browser-only: cancel folding when the page unloads.
window.addEventListener("beforeunload", onUnload, { once: true });

try {
  const { result, newMessages } = await agent.foldEvents(
    pubsubEvents$, // Observable<BaseEvent> or AsyncIterable<BaseEvent>
    {
      onTextMessageContentEvent: ({ event, textMessageBuffer }) => {
        console.log(textMessageBuffer + event.delta);
      },
    },
    { signal: controller.signal },
  );
} finally {
  window.removeEventListener("beforeunload", onUnload);
}
```

Node.js server example (cancels folding on process shutdown without browser APIs):

```ts
const controller = new AbortController();
const onShutdown = () => controller.abort();
process.once("SIGTERM", onShutdown);

try {
  await agent.foldEvents(pubsubEvents$, {}, { signal: controller.signal });
} finally {
  process.off("SIGTERM", onShutdown);
}
```

The returned promise settles when the source completes or errors, or when folding is aborted via `signal` or detached; `RUN_FINISHED` alone does not settle a long-lived stream, and aborting resolves with the events folded so far rather than rejecting. `foldEvents` applies inbound compatibility normalization, schema enforcement (`enforceEvents`), and chunk expansion (`transformChunks`), while omitting the single-run `verifyEvents` boundary. Each `RUN_STARTED` starts a fresh run for per-run state (`result`, pending tool-call tallies, and re-issued tool call argument replacement) while preserving accumulated `messages` and `state`.

## Documentation

- Concepts & architecture: [`docs/concepts`](https://docs.ag-ui.com/concepts/architecture)
- Full API reference: [`docs/sdk/js/client`](https://docs.ag-ui.com/sdk/js/client/overview)

## Contributing

Bug reports and pull requests are welcome! Please read our [contributing guide](https://docs.ag-ui.com/development/contributing) first.

## License

MIT © 2025 AG-UI Protocol Contributors

## Activity snapshots

`MESSAGES_SNAPSHOT.metadata["@ag-ui/client"].authoritativeActivityTypes`
controls which activity types the snapshot replaces. An array owns those types;
`[]` owns none, and `null` owns all types, even for an empty snapshot. Without
a declaration, the existing rule applies: a snapshot containing any activity
replaces all activities, while a transcript-only snapshot preserves them. A missing
namespace or missing field uses this legacy rule. An invalid namespace or field
owns no types, including arrays containing non-string entries.

Authority controls deletion of omitted activity messages. A matching message ID
always updates in place, even for a type outside the declared scope. Existing
message positions are preserved and new IDs are appended in snapshot order.
This convention does not reconcile changed IDs or reposition restored activities.

History projectors must preserve full authority and extend explicit scopes with
the types they reconstruct. `withAuthoritativeActivityTypes` implements this
rule; call it on the incoming snapshot before replacing its messages.
