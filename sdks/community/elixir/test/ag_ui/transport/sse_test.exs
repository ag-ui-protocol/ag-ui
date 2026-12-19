defmodule AgUi.Transport.SSETest do
  use ExUnit.Case, async: true

  alias AgUi.Core.Events.TextMessageContent
  alias AgUi.Transport.SSE

  @pubsub AgUi.Transport.SSETest.PubSub

  defmodule Adapter do
    def send_chunked(test_pid, 200, headers) do
      send(test_pid, {:started, headers})
      {:ok, nil, test_pid}
    end

    def chunk(test_pid, data) do
      send(test_pid, {:chunk, IO.iodata_to_binary(data)})
      {:error, :closed}
    end
  end

  setup do
    start_supervised!({Phoenix.PubSub, name: @pubsub})
    :ok
  end

  test "queued rejected events cannot postpone a due heartbeat indefinitely" do
    test_pid = self()

    stream =
      Task.async(fn ->
        conn = %Plug.Conn{adapter: {Adapter, test_pid}}

        filter = fn _ ->
          send(test_pid, :filter_entered)

          receive do
            :resume_filter -> false
          end
        end

        SSE.stream_events(conn, @pubsub, "filtered", %{filter: filter, keepalive_ms: 40})
      end)

    assert_receive {:started, headers}
    assert {"cache-control", "no-cache"} in headers
    # Keep two rejects queued across the deadline: the second filter would block
    # until resumed if the client restarted its timeout on every rejected event.
    for _ <- 1..2, do: SSE.broadcast(@pubsub, "filtered", :ignored)
    assert_receive :filter_entered
    Process.sleep(60)
    send(stream.pid, :resume_filter)
    assert_receive {:chunk, ": keepalive\n\n"}, 300
    assert %Plug.Conn{state: :chunked} = Task.await(stream)
  end

  test "the router's plug options stream the event on the configured topic" do
    test_pid = self()
    opts = SSE.init(pubsub: @pubsub, topic: "chosen", keepalive_ms: 10_000)

    stream =
      Task.async(fn ->
        SSE.call(%Plug.Conn{adapter: {Adapter, test_pid}}, opts)
      end)

    assert_receive {:started, _}
    event = %TextMessageContent{message_id: "msg", delta: "hello"}
    assert :ok = SSE.broadcast_local(@pubsub, "chosen", event)
    assert_receive {:chunk, "data: " <> frame}
    assert Jason.decode!(String.trim(frame))["delta"] == "hello"
    assert %Plug.Conn{state: :chunked} = Task.await(stream)
  end
end
