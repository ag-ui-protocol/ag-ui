# MCP Middleware

AG-UI middleware that connects an agent run to one or more [MCP](https://modelcontextprotocol.io)
servers. It lists each server's tools, injects them into the run, executes the
resulting tool calls server-side, and loops the agent until no MCP tool calls
remain — all presented to the consumer as a single, continuous run.

## Usage

```ts
import { MCPMiddleware } from "@ag-ui/mcp-middleware";

agent.use(
  new MCPMiddleware([
    {
      type: "http",
      url: "https://example.com/mcp",
      serverId: "example",
      headers: { Authorization: "Bearer <token>" },
    },
  ]),
);
```

## Behavior

- **Tool injection.** Every tool reported by a server is exposed to the agent
  namespaced as `mcp__{serverId}__{tool}` (sanitized to `[a-zA-Z0-9_-]`,
  truncated to 64 characters, and de-duplicated with a `_N` suffix on
  collision). `serverId` defaults to `server{index}` when omitted. Listing
  happens once per middleware instance and is cached.
- **Execution loop.** When a run finishes with a `success` (or omitted) outcome
  and leaves MCP tool calls open, the middleware executes the ones the agent
  issued in the current run (in parallel), emits a `TOOL_CALL_RESULT` for each,
  and — if no other tool call is open — starts another run with the results
  appended. The name and arguments come from the run's tool-call events. A call
  present only in the message history is not executed.
  If non-MCP tool calls remain open (e.g. frontend tools), it stops and hands
  off to the frontend. Tool calls that don't target an injected MCP tool are
  never touched.
- **Single-run presentation.** The whole multi-iteration loop looks like one
  run to the consumer: the first `RUN_STARTED` is forwarded, continuation
  `RUN_STARTED` events are suppressed, and a single terminal `RUN_FINISHED` is
  flushed only when the loop stops.
- **Runaway guard.** `maxIterations` (default `32`) caps the number of
  tool-execution rounds. Values are clamped to a positive integer.
- **Redirects.** MCP requests follow no redirect and stay on the configured
  server's origin. Every request goes through `fetchWithoutRedirects` from
  `@ag-ui/client` and is sent with `redirect: "manual"`. A redirect response
  fails the request with an error that names only the status and the origin,
  such as `Refused a 302 redirect from <origin>`, so `connect()` fails at
  once. A request to another origin is refused before it is sent. Configure
  each server with its final URL. An MCP server reached through a redirect
  (http to https, a trailing slash, a moved path) no longer connects.
- **React Native and the whatwg-fetch polyfill.** On a runtime whose fetch
  follows redirects itself, no request to an MCP server is sent: such a fetch
  would re-send the configured headers and the tool-call body to a redirect
  target. To send from such a runtime, install a global fetch that does not
  follow redirects and set `fetchHonorsManualRedirect: true`. Only a literal
  `true` opts in: `"true"`, `1` or any other value keeps the refusal.

## Configuration

```ts
interface MCPClientConfig {
  type: "http" | "sse";
  url: string;
  serverId?: string;
  headers?: Record<string, string>;
}

interface MCPMiddlewareOptions {
  maxIterations?: number; // default 32
  // Only for a runtime whose fetch ignores redirect: "manual" (React Native,
  // the whatwg-fetch polyfill). Only a literal true opts in.
  fetchHonorsManualRedirect?: boolean;
}
```

Per-request auth is supported by constructing the middleware per request with
`headers` set — they're stamped on outbound MCP requests via the transport's
`requestInit`. This covers both channels of both transports: the POST requests
and the GET request that opens the event stream.
