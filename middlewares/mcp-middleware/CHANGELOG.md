# Changelog

## 0.0.4 — 2026-12-24

- Executes open MCP tool calls only after a run that finished with a `success` (or omitted) outcome. A run that ends with an `interrupt` or `cancelled` outcome is passed on unchanged: its open calls stay open, its `RUN_FINISHED` reaches the consumer, and no continuation run starts. A stream that ends without `RUN_FINISHED` executes nothing either.

## 0.0.3 — 2026-12-21

- MCP requests follow no redirect and stay on the configured server's origin. Every request is sent with `redirect: "manual"`, and a redirect response fails it with an error such as `Refused a 302 redirect from <origin>: redirects are not followed; configure the final URL instead`, so `connect()` fails at once. A request to another origin is refused before it is sent. Configure each server with its final URL.
- `redirect: "error"` is not used, so the middleware runs on Cloudflare Workers without the `fetch_redirect_error` compatibility flag.
- Sends no request to an MCP server on a runtime whose fetch follows redirects itself (React Native, or the whatwg-fetch polyfill); such a fetch would re-send the configured headers and the tool-call body to a redirect target. To send from such a runtime, install a global fetch that does not follow redirects and pass `fetchHonorsManualRedirect: true` in `MCPMiddlewareOptions`. Only a literal `true` opts in: `"true"`, `1` or any other value keeps the refusal.
- The redirect checks use `fetchWithoutRedirects` from `@ag-ui/client`, the same check `HttpAgent` uses, so the `@ag-ui/client` peer dependency is now `>=1.0.7`.

### Breaking changes

- An MCP server reached through a redirect (http to https, a trailing slash, a moved path) no longer connects. Configure its final URL.
- On React Native or the whatwg-fetch polyfill, the middleware sends nothing unless `fetchHonorsManualRedirect: true` is set.
- `@ag-ui/client` 1.0.7 or later is required.

## 0.0.2 — 2026-09-11

- Lists tools from MCP servers, injects them namespaced as `mcp__{server}__{tool}` (truncated to 64 chars, deduped), and executes tool calls server-side.
- Multi-iteration tool loops now present as a single run: RUN_STARTED suppressed on continuations, RUN_FINISHED flushed only when the loop stops.
- Forwards `serverConfig.headers` to both transports via `requestInit` for per-request auth; caches `listTools` results per instance.
- Syncs tool results into downstream `agent.messages` so subsequent iterations consume results instead of re-emitting the call.
- Buffers RUN_FINISHED until tool results are emitted to avoid post-RUN_FINISHED validation failures.
- Routes `onRunComplete` rejections to `subscriber.error` and guards `client.close()` so failures cannot hang the stream.
- SSE transport now imported lazily, avoiding an `eventsource` load-time failure under Bun.
- Logs tool-execution and per-server listing failures server-side.
- Added MIT LICENSE file and license field for published package.

### Breaking changes

- `@ag-ui/client` moved from dependencies to a peer dependency (>=0.0.40); consumers must install it themselves.
