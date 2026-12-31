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
  When one stream carries several runs, only the calls of the last one are
  executed. A call of an earlier run stays open, even if that run succeeded,
  unless the last run issues it again with its arguments. A call that had
  arguments before and is started again without them stays open with a warning.
  A call the agent answered itself is not executed.
  If non-MCP tool calls remain open (e.g. frontend tools), it stops and hands
  off to the frontend. Tool calls that don't target an injected MCP tool are
  never touched.
- **Interrupted runs.** A middleware instance remembers the open MCP calls of a
  run that ended with an `interrupt` outcome. A later run on the same thread can
  leave such a call open and finish successfully. The middleware then executes
  the call once if the run's `resume` approves it.
  - An answer approves the call if its status is `resolved` and its payload is
    an object with `approved: true`. The status `resolved` alone is not enough.
  - If your application uses another payload shape, set `isApproved`. It gets
    the `resolved` resume entry and the interrupt, and must return `true` to
    approve. If it throws or returns anything else, the call stays open. It is
    never called for a `cancelled` answer.
  - If several interrupts cover a call, every one of them must be approved.
  - An interrupt with a `toolCallId` covers only that call.
  - A call that was declined or not answered yet stays open, even if the agent
    issues it again under the same id, with or without arguments. The same is
    true for an answer that `isApproved` doesn't recognise. A declined call can
    run only if the agent issues it again and a new interrupt for it is approved.
  - An approval counts once, for one run. If a resumed run fails or is
    cancelled, you can repeat it with the same approval.
  - A new interrupt on the thread replaces the earlier ones, so earlier answers
    no longer count. If it names an earlier call in `toolCallId`, that call
    waits for the new answer, unless it was declined.
  - An approved call runs only with the tool it was issued for, even if that
    tool has another exposed name in the resumed run. If the tool is no longer
    listed, the call stays open with a warning.
  - If the resumed run issues an approved call again with arguments, it runs
    with the new ones. If it starts the call again without arguments, the
    remembered ones are used, never those in the message history. Without an
    approval for that tool, the call stays open with a warning.
  - The continuation run gets no `resume`, because the resumed run already
    received the answers.
  - The memory belongs to the instance and holds the latest 1000 calls. After a
    restart, in another process, or with a middleware constructed per request,
    an approved call is not executed unless the agent issues it again in the
    resumed run.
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
  // Whether an answer approves a call an interrupted run left open.
  // Default: the payload is an object with approved: true.
  isApproved?: (answer: ResumeEntry, interrupt: Interrupt) => boolean;
}
```

Per-request auth is supported by constructing the middleware per request with
`headers` set — they're stamped on outbound MCP requests via the transport's
`requestInit`. This covers both channels of both transports: the POST requests
and the GET request that opens the event stream.
