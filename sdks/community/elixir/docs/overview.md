# Elixir SDK overview

`ag_ui_ex` is the community Elixir implementation of the AG-UI protocol. It provides typed events, JSON and SSE encoding, Plug and Phoenix transports, middleware, a state manager with JSON Patch operations, and an HTTP client.

## Installation

To use the published package, add this dependency in `mix.exs` and run `mix deps.get`:

```elixir
def deps do
  [{:ag_ui_ex, "~> 0.1.0"}]
end
```

The examples below describe the SDK in this source tree. Consult the [HexDocs for your installed release](https://hexdocs.pm/ag_ui_ex) when working with a published version.

## Encode a complete message

```elixir
alias AgUi.Core.Events
alias AgUi.Encoder.EventEncoder

events = [
  %Events.RunStarted{thread_id: "t1", run_id: "r1"},
  %Events.TextMessageStart{message_id: "m1", role: "assistant"},
  %Events.TextMessageContent{message_id: "m1", delta: "Hi"},
  %Events.TextMessageEnd{message_id: "m1"},
  %Events.RunFinished{thread_id: "t1", run_id: "r1"}
]

sse = Enum.map_join(events, &EventEncoder.encode/1)
{:ok, %{"type" => "RUN_STARTED", "thread_id" => "t1"}} =
  events |> hd() |> EventEncoder.encode_json() |> EventEncoder.decode_json()
```

`encode/1` returns a binary containing an SSE frame; `encode_json/1` returns plain JSON. Protocol structs use camelCase on the wire. Application map keys, including keys inside state, results and custom payloads, keep their spelling.

## Plug and Phoenix

Configure an authorized Phoenix route with a running PubSub server and an explicit topic:

```elixir
# Inside the Phoenix router
get "/ag-ui/events", AgUi.Transport.SSE, pubsub: MyApp.PubSub, topic: "ag_ui:events"
```

Call `AgUi.Transport.SSE.broadcast(MyApp.PubSub, "ag_ui:events", event)` from a producer to deliver an event on that topic. A Phoenix socket can also register a concrete channel:

```elixir
defmodule MyAppWeb.AgentChannel do
  use AgUi.Transport.Channel
end
```

In your existing Phoenix socket module:

```elixir
channel "ag_ui:*", MyAppWeb.AgentChannel
```

Use the joined topic as the destination. For example, publish all events for a thread on `"ag_ui:thread:t1"`; a subscriber doesn't need a thread ID inside each text or tool event. The host application authorizes joins and chooses which clients may receive each topic.

## State management

```elixir
alias AgUi.State.Manager

{:ok, pid} = Manager.start_link()
{:ok, _snapshot} = Manager.set(pid, %{"progress" => 0})
{:ok, _delta} = Manager.patch(pid, [%{"op" => "replace", "path" => "/progress", "value" => 75}])
%{"progress" => 75} = Manager.get(pid)
```

## Middleware

```elixir
alias AgUi.Core.Events.RunStarted
alias AgUi.Middleware.Pipeline

pipeline =
  Pipeline.new()
  |> Pipeline.add(:timestamp, &Pipeline.add_timestamp/1)
  |> Pipeline.add(:validate_type, &Pipeline.validate_type/1)

{:ok, event} = Pipeline.run(pipeline, %RunStarted{thread_id: "t1", run_id: "r1"})
```

## HTTP client

Use `connect_and_stream/3` when a callback must observe every event through the first `RUN_FINISHED` or `RUN_ERROR` from a fast response. Events after that terminal event are not delivered to the callback. Subscribe separately only when the caller also consumes an independent copy as public mailbox messages. With no `:run_input`, the client opens a GET stream; providing a `RunAgentInput` struct sends a POST. Events arrive as maps with string keys.

```elixir
alias AgUi.Client.HttpAgent

{:ok, client} = HttpAgent.start_link(url: "http://localhost:4000/ag-ui/events")
result = HttpAgent.connect_and_stream(client, fn event -> IO.inspect(event["type"]) end, 5_000)

:ok = HttpAgent.disconnect(client)
```

`connect_and_stream/3` registers the callback before opening the request. `stream/3` attaches a callback to an already active request. Both return `:ok` after `RUN_FINISHED` or `RUN_ERROR`, and `{:error, reason}` on timeout or transport failure. HTTPS verifies both the certificate chain and hostname against the operating system trust store. Redirects are not followed automatically. The client limits each SSE frame to 1 MiB by default and returns `{:error, :sse_frame_too_large}` when that bound is exceeded; pass `max_sse_frame_bytes: bytes` to choose a smaller positive limit.

## Modules

| Module | Purpose |
| --- | --- |
| `AgUi.Core.Events` | Event types and structs |
| `AgUi.Core.Types` | Messages, tools, context and run input |
| `AgUi.Encoder.EventEncoder` | JSON and SSE encoding |
| `AgUi.Transport.SSE` | Plug/PubSub SSE transport |
| `AgUi.Transport.Channel` | Phoenix Channel macros |
| `AgUi.State.Manager` | State snapshots and JSON Patch |
| `AgUi.Middleware.Pipeline` | Event middleware |
| `AgUi.Client.HttpAgent` | HTTP event consumer |

## Resources

- [Hex package](https://hex.pm/packages/ag_ui_ex)
- [API documentation](https://hexdocs.pm/ag_ui_ex)
- [Standalone source](https://github.com/peguesj/ag_ui_ex)
- [Development setup](../CONTRIBUTING.md)
- [License](../LICENSE)
