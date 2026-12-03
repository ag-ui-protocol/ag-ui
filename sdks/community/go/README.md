# AG-UI Go SDK

Go models, event codecs, an HTTP/SSE client, and an SSE server writer for AG-UI.

Start with the [Go overview](../../../docs/sdk/go/overview.mdx), then use the
[client guide](../../../docs/sdk/go/client/overview.mdx),
[SSE reference](../../../docs/sdk/go/client/sse-client.mdx),
[event reference](../../../docs/sdk/go/core/events.mdx), and
[encoding guide](../../../docs/sdk/go/encoding/overview.mdx).
The [example server](example/server/README.md) and
[example client](example/client) provide runnable consumers.

## Verify a checkout

Use the Go versions declared in each module's `go.mod`. From the repository
root, test each module separately because SDK-root `./...` excludes nested
modules:

```sh
for module in sdks/community/go sdks/community/go/example/client \
  sdks/community/go/example/server integrations/community/genkit/go/genkit \
  integrations/community/genkit/go/examples; do
  (cd "$module" && GOWORK=off go test ./...) || exit 1
done
```

The current checkout and a published module version can expose different APIs.
The documentation examples use `types.RunAgentInput`, and `Frame.Data` contains
the JSON payload rather than an SSE event name. Cancel the request context to
stop an active stream; applications own reconnection and resume policy.
