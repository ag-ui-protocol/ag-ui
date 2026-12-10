# Elixir SDK overview

`ag_ui_ex` is the community Elixir implementation of the AG-UI protocol. It provides typed events, JSON/SSE encoding, Plug and Phoenix transports, middleware, a GenServer state manager with JSON Patch operations, and an HTTP client.

## Installation

```elixir
def deps do
  [{:ag_ui_ex, "~> 0.1.0"}]
end
```

Run `mix deps.get`.

## Encode an event

```elixir
alias AgUi.Core.Events
alias AgUi.Encoder.EventEncoder

event = %Events.RunStarted{thread_id: "thread-001", run_id: "run-001"}
sse = EventEncoder.encode(event)
{:ok, decoded} = EventEncoder.decode_json(EventEncoder.encode_json(event))
```

## Plug and Phoenix

For a host with Phoenix PubSub configured, forward a route to `AgUi.Transport.SSE`, supplying the host's PubSub server and a topic. Use `AgUi.Transport.SSE.broadcast/3` to publish events. Phoenix Channel consumers can use `AgUi.Transport.Channel` in their own channel module. The host application is responsible for authorization and topic isolation.

## State management

```elixir
alias AgUi.State.Manager
{:ok, pid} = Manager.start_link(name: :example_state)
{:ok, _} = Manager.set(pid, %{"progress" => 0})
{:ok, _} = Manager.patch(pid, [%{"op" => "replace", "path" => "/progress", "value" => 75}])
%{"progress" => 75} = Manager.get(pid)
```

## Middleware

```elixir
alias AgUi.Middleware.Pipeline
pipeline = Pipeline.new()
  |> Pipeline.add(:timestamp, &Pipeline.add_timestamp/1)
  |> Pipeline.add(:validate_type, &Pipeline.validate_type/1)
{:ok, processed_event} = Pipeline.run(pipeline, event)
```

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

The HTTP client exposes `start_link/1`, `subscribe/1`, `connect/1`, `stream/3` and `disconnect/1`. Version 0.1.0 buffers HTTP responses; incremental delivery and protocol conformance improvements are follow-up work.

## Resources

- [Hex package](https://hex.pm/packages/ag_ui_ex)
- [API documentation](https://hexdocs.pm/ag_ui_ex)
- [Standalone source](https://github.com/peguesj/ag_ui_ex)
- [Development setup](../CONTRIBUTING.md)
- [License](../LICENSE)
