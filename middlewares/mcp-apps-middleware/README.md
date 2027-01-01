# @ag-ui/mcp-apps-middleware

MCP Apps middleware for AG-UI that enables UI-enabled tools from MCP (Model Context Protocol) servers.

## Installation

```bash
npm install @ag-ui/mcp-apps-middleware
# or
pnpm add @ag-ui/mcp-apps-middleware
```

## Usage

```typescript
import { MCPAppsMiddleware } from "@ag-ui/mcp-apps-middleware";

const agent = new YourAgent().use(
  new MCPAppsMiddleware({
    mcpServers: [
      {
        type: "http",
        url: "http://localhost:3001/mcp",
        serverId: "weather-server",
      },
    ],
  }),
);
```

## Features

- Discovers model-visible tools from MCP servers, including prerequisites without UI metadata
- Injects tools into the agent's tool list
- Executes the tool calls issued in the current run and returns their results; emits activity snapshots only for tools with UI resource URIs
- Supports proxied MCP requests for frontend resource fetching

Tools are model-visible by default. An explicit `_meta.ui.visibility` list must include `"model"` to expose a tool to the agent; app-only tools remain available through the iframe proxy. For example, Excalidraw's `read_me` returns the format guide as a normal tool result, while `create_view` also produces a UI activity.

After a tool returns, including a UI tool, the middleware continues the agent with the original call ID and result. The model can finish its turn without a separate user message. It waits for unresolved frontend tool calls and preserves interrupted or cancelled runs. Tool chains are limited to ten rounds; exceeding the limit fails the stream.

The name and arguments of an executed call come from the run's tool-call events. A call present only in the message history is not executed, stays open, and does not hold up the continuation. This includes a call left open by an earlier run, also when one stream carries several runs: it runs only if the agent issues it again.

After an approval, the agent must issue the approved call again with its arguments: a call issued again without them stays open with a warning, because arguments are never taken from the message history or from an earlier run. This holds wherever the call appeared before: in the input, a messages snapshot, or an earlier run or continuation.

## Configuration

```typescript
interface MCPAppsMiddlewareConfig {
  mcpServers?: MCPClientConfig[];
  discoveryFailureMode?: "continue" | "throw"; // Default: "continue"
}

type MCPClientConfig =
  | {
      type: "http";
      url: string;
      headers?: Record<string, string>;
      serverId?: string;
    }
  | {
      type: "sse";
      url: string;
      headers?: Record<string, string>;
      serverId?: string;
    };
```

### Server ID

The optional `serverId` field provides a stable identifier for the server. This is useful when:

- Server URLs may change (e.g., different environments)
- You want human-readable server identification
- Frontend code needs to reference servers by name

If `serverId` is not provided, the server is identified by an MD5 hash of its transport `type` and `url` only.

## Activity Snapshot

The middleware emits activity snapshots with the following structure:

```typescript
{
  type: "ACTIVITY_SNAPSHOT",
  activityType: "mcp-apps",
  content: {
    result: MCPToolCallResult,     // Result from the tool execution
    resourceUri: string,           // URI of the UI resource to fetch
    serverHash: string,            // MD5 hash of transport type and URL only
    serverId?: string,           // Server ID (if configured)
    toolInput: Record<string, unknown>  // Arguments passed to the tool
  },
  replace: true
}
```

The frontend should fetch the resource content via proxied MCP request using `resourceUri` and either `serverHash` or `serverId`.

## Proxied MCP Requests

The middleware supports proxied MCP requests from the frontend. Pass a `ProxiedMCPRequest` in `forwardedProps.__proxiedMCPRequest`:

```typescript
interface ProxiedMCPRequest {
  serverHash: string; // MD5 hash of transport type and URL only
  serverId?: string; // Optional server ID for lookup
  method: string; // MCP method (e.g., "resources/read", "tools/call")
  params?: Record<string, unknown>;
}
```

Server lookup prefers `serverId` if provided, falling back to `serverHash`.

## Exported Utilities

```typescript
import {
  MCPAppsActivityType, // "mcp-apps" constant
  getServerHash, // Hash transport type and URL; excludes headers
} from "@ag-ui/mcp-apps-middleware";
```

## Proxy connections

Requires `@modelcontextprotocol/sdk >=1.15.0`. Version 1.15.0 is the first release
with custom `fetch` support in both HTTP and SSE client transports, and it includes
HTTP `terminateSession()`. These APIs enforce the origin guard and session cleanup.
The lockfile pins this package's SDK to 1.15.0 so CI tests the minimum supported version.

The middleware accepts only `tools/call`, `resources/read`, `notifications/message`, and `ping` from an iframe proxy request.
It rejects other methods before it connects to the MCP server.
HTTP discovery, tool calls, and proxy requests delete their MCP sessions before closing the client.
Session deletion uses its own three-second abort signal so cleanup can run after a failed handshake aborts the SDK signal.
If a server rejects session deletion or does not respond within three seconds, the client still closes and preserves the original operation result.

Server hashes exclude headers so browser-visible references do not contain a checksum of credentials.
This changes hashes for servers configured with headers. Recreate activity messages after upgrading;
use stable `serverId` values for references that must survive configuration changes.
If multiple configurations share a transport type and URL, each must have a distinct `serverId`.
Hash-only requests for that endpoint are rejected because they cannot identify the intended credential scope.

MCP connections do not follow redirects, and transport requests must stay on the configured origin.
URLs must use HTTP(S) and must not contain embedded user credentials.

Discovery continues past unavailable servers by default. Set `discoveryFailureMode: "throw"`
to stop before invoking the agent if any configured server cannot provide its tools.
Proxy responses and thrown discovery errors omit raw upstream response bodies.
Server-side diagnostics include `serverId`, the credential-free server hash, and the
original error in both discovery modes and on proxy failures. Treat these logs as
operator-only data: upstream errors can include private response bodies.

## Tool visibility

Discovery reads `_meta.ui.resourceUri`, with `_meta["ui/resourceUri"]` as a legacy fallback.
When `_meta.ui.visibility` is omitted, tools remain visible to the model by default.
An explicit visibility list must include `"model"` for model-facing discovery.
Tools marked `["app"]` stay hidden from the model and remain callable through the iframe proxy.

## A2UI over MCP

`A2uiMcpMiddleware` implements [A2UI over MCP](https://a2ui.org/guides/a2ui-over-mcp/)
as defined for [A2UI 1.0](https://a2ui.org/specification/v1.0-a2ui/): when an MCP tool
declares an A2UI resource, the tool result is rendered as a native A2UI 1.0 surface.
There is no iframe, no additional LLM call and no LLM-generated UI.

It is a separate middleware in the `@ag-ui/mcp-apps-middleware/a2ui` entry point. It
needs `@a2ui/web_core` as an optional peer dependency, so `MCPAppsMiddleware` users
without A2UI install nothing extra.

```bash
pnpm add @a2ui/web_core
```

Put it in front of `MCPAppsMiddleware`. That middleware discovers and executes the MCP
tools; this one turns its output into A2UI:

```typescript
import { MCPAppsMiddleware } from "@ag-ui/mcp-apps-middleware";
import { A2uiMcpMiddleware } from "@ag-ui/mcp-apps-middleware/a2ui";

const agent = new YourAgent().use(
  new A2uiMcpMiddleware(),
  new MCPAppsMiddleware({
    mcpServers: [
      /* ... */
    ],
  }),
);
```

| Option                    | Default | Purpose                                                                     |
| ------------------------- | ------- | --------------------------------------------------------------------------- |
| `catalogs`                | none    | Enables validation against these catalogs                                   |
| `templateCacheTtlMs`      | 5 min   | Lifetime of cached templates                                                |
| `templateCacheMaxEntries` | 100     | Maximum number of cached templates; the oldest entry is evicted first       |
| `maxPayloadBytes`         | 256 KB  | Limit per template and per tool result (embedded A2UI or structuredContent) |
| `actions`                 | `agent` | `mcp` sends actions to the server's `a2ui_action` tool, see below           |

The middleware emits the activity type `a2ui-surface` (`A2UI_ACTIVITY_TYPE`), like
`A2UIMiddleware`. Its operations carry `version: "1.0"`, so the client needs a renderer
that supports A2UI 1.0.

Surfaces only render where the host implements the catalog of the template. Catalog
negotiation (`supportedCatalogIds`) is not supported yet. With `catalogs` set to the
catalogs of the host, an unknown catalog fails on the server, and the model still gets
the text result of the tool.

### Opting in as an MCP server

Declare the resource on the tool:

```typescript
server.registerTool(
  "getCustomer",
  {
    inputSchema,
    _meta: {
      ui: {
        resourceUri: "a2ui://customer-details",
        mimeType: "application/a2ui+json",
      },
    },
  },
  async (input) => ({
    content: [{ type: "text", text: "Customer loaded." }],
    structuredContent: { customer: await loadCustomer(input.id) },
  }),
);
```

Serve the template as a JSON array of A2UI 1.0 messages. Only `createSurface` and
`updateComponents` are allowed; put default data into `createSurface.dataModel`. Set
`catalogId`: A2UI 1.0 has no implicit default catalog.

The result provides the data in one of two ways:

- `structuredContent` becomes the `dataModel` of every surface in the template.
  Bindings such as `{ "@path": "/customer/name" }` resolve against it.
- An `EmbeddedResource` with MIME type `application/a2ui+json` carries
  `updateDataModel` or `updateComponents` operations, as in the A2UI guide. They are
  used as they are, and `structuredContent` is ignored.

A `_meta.ui.resourceUri` on the result overrides the one on the tool.

### What the middleware does

1. It picks up the `mcp-apps` activity snapshots of `MCPAppsMiddleware`. `ui://`
   resources (HTML MCP Apps) pass through unchanged.
2. It reads the resource through the proxied `resources/read` of `MCPAppsMiddleware`,
   so server config, headers and transport checks are shared. Templates are cached per
   server and URI for the TTL. Concurrent calls share one read, and failed reads are
   not cached. Resources with another MIME type pass through.
3. It folds `updateComponents` into `createSurface` unless the update replaces existing
   component IDs, and it renames each surface to `<templateSurfaceId>-<toolCallId>`.
   The cached template stays unchanged.
4. If `catalogs` is set, it validates the result with the `MessageProcessor` of
   `@a2ui/web_core` in strict mode. Without it, only the message structure and the size
   limit are checked.
5. It replaces the snapshot with
   `{ activityType: "a2ui-surface", messageId: "a2ui-surface-<toolCallId>", content: { a2ui_operations } }`.
   On errors, including tool results with `isError`, the content follows the
   `a2ui-surface` lifecycle: `{ status: "failed", error }`. Other fields of the source
   event, such as `timestamp`, are kept.
6. It adds `mcp: { serverHash, serverId, resourceUri, presentationId }` to the content.
   The client sends it back unchanged with each action.

The tool result for the model (`TOOL_CALL_RESULT`) is not changed.

### Actions

The client sends a run with `forwardedProps.a2uiAction = { userAction, mcp }`
(type `A2uiAction`). `userAction` is the A2UI 1.0 action payload.

- `actions: "agent"`: the run passes through unchanged, for example to
  `A2UIMiddleware`, which turns `userAction` into a `log_a2ui_event` tool call for the
  model.
- `actions: "mcp"`: the middleware calls the server's `a2ui_action` tool through the
  proxied `tools/call` of `MCPAppsMiddleware`, with the template surface ID. The agent
  is not invoked. The operations of the result go through the same size limit,
  renaming and validation as tool results and are appended to the activity with one
  `ACTIVITY_DELTA` (`/a2ui_operations/-`). The action passes on to the agent only if it
  cannot have reached the server: the template cannot be loaded, the surface is not part
  of it, or the run was cancelled. Once `a2ui_action` has been called, the middleware
  never passes the action on: if the call fails, the result has `isError`, or its
  operations exceed the size limit or are invalid, the action's run ends with
  `RUN_ERROR` (`code: "a2ui_action_failed"`) and the surface stays unchanged. The server
  may still have performed the action, and a retry by the user is not deduplicated, so
  make state-changing actions idempotent.
  With `catalogs`, action results are validated without requiring that referenced
  components exist, because they can come from earlier actions.

On the server, hide `a2ui_action` from the model with `_meta: { ui: { visibility: ["app"] } }`.
With `actions: "mcp"`, every server whose surfaces have actions must provide
`a2ui_action` and handle all of their actions; use `actions: "agent"` to let the model
handle them.

With `actions: "mcp"`:

- The client must send `content.mcp` of the activity back as `a2uiAction.mcp`. Without
  it, the action passes on to the agent.
- Handled actions reach neither the model nor the message history. The model does not
  learn about the change, and a persisted thread does not replay it.

### Design: a decorator for `MCPAppsMiddleware`

`A2uiMcpMiddleware` does not talk to MCP servers itself. It has the same interface as
`MCPAppsMiddleware`, wraps it and works only on its output (Decorator pattern). As a
result:

- MCP connections, tool discovery and execution, auth headers and transport checks
  exist only once, in `MCPAppsMiddleware`.
- The middleware needs no MCP configuration of its own.
- Tools without A2UI resources and HTML MCP Apps pass through untouched.
- Apps that do not use A2UI do not add it and are not affected.

`mcp-apps` snapshots carry no `toolCallId`, so the middleware takes it from the
`TOOL_CALL_RESULT` that `MCPAppsMiddleware` emits right before each snapshot.

### Limitations

- The tool definition must declare `_meta.ui.resourceUri`. Without it,
  `MCPAppsMiddleware` treats the tool as a supporting tool and emits no snapshot.
- `callRendererFunction` and `callAgentFunction` are not supported.
- Actions need the activity message on the client: `ACTIVITY_DELTA` patches it by
  `messageId`. The operation list grows with every handled action. Cancelling a run
  before `a2ui_action` is called skips the call.
- The template cache is invalidated by TTL only; expired entries are removed on the
  next load, and at most `templateCacheMaxEntries` templates are kept. It belongs to
  one middleware instance, so use one instance per `MCPAppsMiddleware`.

## License

MIT

## Verification

Run the opt-in public Excalidraw integration test from the repository root:

```sh
MCP_APPS_LIVE_TEST=1 pnpm exec nx run @ag-ui/mcp-apps-middleware:test --skip-nx-cache
```

This exercises real MCP tool discovery, prerequisite and UI tool execution, and UI resource retrieval. Model choice, browser rendering, and replay behavior require downstream application validation.

Failed middleware results carry `metadata["ag-ui:tool-result"].error`. The string marker (including an empty string) preserves error status through client history without changing the result payload. Claude SDK recovery reads this marker when no explicit tool-message `error` is present.
