defmodule AgUi.Transport.SSE do
  @moduledoc """
  Streams AG-UI events over Server-Sent Events. Add Plug and Phoenix PubSub to
  your application to use this transport.

  ## Phoenix router

      scope "/ag-ui" do
        pipe_through :api
        get "/events", AgUi.Transport.SSE, pubsub: MyApp.PubSub, topic: "ag_ui:events"
      end

  ## Plug router

      forward "/ag-ui/events",
        to: AgUi.Transport.SSE,
        init_opts: [pubsub: MyApp.PubSub, topic: "ag_ui:events"]

  ## Controller

      def stream(conn, _params) do
        AgUi.Transport.SSE.stream_events(conn, MyApp.PubSub, "ag_ui:events")
      end
  """
  alias AgUi.Encoder.EventEncoder

  if Code.ensure_loaded?(Plug) do
    @behaviour Plug
  end

  @compile {:no_warn_undefined, [Plug.Conn, Phoenix.PubSub]}
  @type option ::
          {:pubsub, module()}
          | {:topic, String.t()}
          | {:filter, (struct() -> boolean())}
          | {:keepalive_ms, pos_integer()}

  if Code.ensure_loaded?(Plug.Conn) do
    @typep connection :: Plug.Conn.t()
  else
    @typep connection :: struct()
  end

  @default_keepalive_ms 15_000

  @doc "Initializes the SSE plug with its PubSub server and optional stream settings."
  def init(opts) do
    %{
      pubsub: Keyword.fetch!(opts, :pubsub),
      topic: Keyword.get(opts, :topic, "ag_ui:events"),
      filter: Keyword.get(opts, :filter, fn _event -> true end),
      keepalive_ms: Keyword.get(opts, :keepalive_ms, @default_keepalive_ms)
    }
  end

  @doc "Starts a stream with the options returned by `init/1`."
  def call(conn, %{pubsub: pubsub, topic: topic} = opts) do
    stream_events(conn, pubsub, topic, opts)
  end

  @doc """
  Forwards events on the PubSub topic until the connection closes. After
  `keepalive_ms` without an outgoing frame, sends a keepalive comment.
  Events rejected by the filter do not postpone the keepalive.
  """
  @spec stream_events(connection(), module(), String.t(), map()) :: connection()
  def stream_events(conn, pubsub, topic, opts \\ %{}) do
    filter = Map.get(opts, :filter, fn _event -> true end)
    interval = Map.get(opts, :keepalive_ms, @default_keepalive_ms)

    unless is_integer(interval) and interval > 0 do
      raise ArgumentError, ":keepalive_ms must be a positive integer"
    end

    :ok = Phoenix.PubSub.subscribe(pubsub, topic)

    conn
    |> Plug.Conn.put_resp_content_type("text/event-stream")
    |> Plug.Conn.put_resp_header("cache-control", "no-cache")
    |> Plug.Conn.put_resp_header("connection", "keep-alive")
    |> Plug.Conn.put_resp_header("x-accel-buffering", "no")
    |> Plug.Conn.send_chunked(200)
    |> stream_loop(filter, interval, next_deadline(interval))
  end

  @doc "Sends one AG-UI event over an existing chunked SSE connection."
  @spec send_event(connection(), struct()) :: {:ok, connection()} | {:error, term()}
  def send_event(conn, event), do: Plug.Conn.chunk(conn, EventEncoder.encode(event))

  @doc "Sends a batch of AG-UI events over an existing chunked SSE connection."
  @spec send_events(connection(), [struct()]) :: {:ok, connection()} | {:error, term()}
  def send_events(conn, events),
    do: Plug.Conn.chunk(conn, Enum.map(events, &EventEncoder.encode/1))

  @doc "Broadcasts an event to subscribers of the exact topic on all nodes."
  @spec broadcast(module(), String.t(), struct()) :: :ok | {:error, term()}
  def broadcast(pubsub, topic, event),
    do: Phoenix.PubSub.broadcast(pubsub, topic, {:ag_ui_event, event})

  @doc "Broadcasts an event to subscribers of the exact topic on the current node."
  @spec broadcast_local(module(), String.t(), struct()) :: :ok | {:error, term()}
  def broadcast_local(pubsub, topic, event),
    do: Phoenix.PubSub.local_broadcast(pubsub, topic, {:ag_ui_event, event})

  defp stream_loop(conn, filter, interval, deadline) do
    remaining = deadline - System.monotonic_time(:millisecond)

    if remaining <= 0 do
      keepalive(conn, filter, interval)
    else
      receive do
        {:ag_ui_event, event} ->
          if filter.(event) do
            case send_event(conn, event) do
              {:ok, next} -> stream_loop(next, filter, interval, next_deadline(interval))
              {:error, _} -> conn
            end
          else
            stream_loop(conn, filter, interval, deadline)
          end

        :keepalive ->
          keepalive(conn, filter, interval)
      after
        remaining -> keepalive(conn, filter, interval)
      end
    end
  end

  defp keepalive(conn, filter, interval) do
    case Plug.Conn.chunk(conn, ": keepalive\n\n") do
      {:ok, next} -> stream_loop(next, filter, interval, next_deadline(interval))
      {:error, _} -> conn
    end
  end

  defp next_deadline(interval), do: System.monotonic_time(:millisecond) + interval
end
