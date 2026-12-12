defmodule AgUi.Client.HttpAgentLoopbackTest do
  use ExUnit.Case, async: true

  alias AgUi.Client.HttpAgent

  # Run by default in CI and locally. Only opt out on hosts known to deny TCP listeners.
  @moduletag :loopback
  if System.get_env("AG_UI_SKIP_LOOPBACK") == "1" do
    @moduletag skip: "AG_UI_SKIP_LOOPBACK=1: host cannot open a loopback TCP listener"
  end

  test "httpc delivers a chunked event before the server releases the terminal chunk" do
    {:ok, _apps} = Application.ensure_all_started(:inets)

    {:ok, listener} =
      :gen_tcp.listen(0, [:binary, active: false, packet: :line, ip: {127, 0, 0, 1}])

    {:ok, port} = :inet.port(listener)
    parent = self()

    try do
      peer =
        Task.async(fn ->
          {:ok, sock} = :gen_tcp.accept(listener, 5_000)

          try do
            {:ok, request_line} = :gen_tcp.recv(sock, 0, 5_000)
            assert request_line =~ "GET /events HTTP/"
            read_headers(sock)

            :ok =
              :gen_tcp.send(
                sock,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
              )

            # OTP's inets client may coalesce very small TCP reads. Keep the
            # response open while sending enough harmless SSE comment data to
            # force body delivery before the terminal chunk exists.
            padding = ":" <> :binary.copy("padding", 2_048) <> "\n"

            :ok =
              send_chunk(sock, "data:{\"type\":\"CUSTOM\",\"value\":\"雪\"}\r\n\r\n" <> padding)

            send(parent, :waiting_for_release)

            receive do
              :release -> :ok
            after
              5_000 -> flunk("client did not consume first event while the peer was open")
            end

            :ok = send_chunk(sock, "data:{\"type\":\"RUN_FINISHED\"}\n\n")
            :ok = :gen_tcp.send(sock, "0\r\n\r\n")
          after
            :gen_tcp.close(sock)
          end
        end)

      client =
        start_supervised!({HttpAgent, url: "http://127.0.0.1:#{port}/events", timeout: 5_000})

      :ok = HttpAgent.subscribe(client)
      :ok = HttpAgent.connect(client)
      assert_receive :waiting_for_release, 2_000
      assert_receive {:ag_ui_event, %{"type" => "CUSTOM", "value" => "雪"}}, 2_000
      assert HttpAgent.status(client) == :connected
      send(peer.pid, :release)
      assert :ok = HttpAgent.stream(client, &send(self(), {:callback, &1}), 2_000)
      assert_receive {:callback, %{"type" => "RUN_FINISHED"}}
      Task.await(peer)
    after
      :gen_tcp.close(listener)
    end
  end

  defp read_headers(sock) do
    case :gen_tcp.recv(sock, 0, 5_000) do
      {:ok, "\r\n"} -> :ok
      {:ok, _header} -> read_headers(sock)
    end
  end

  defp send_chunk(sock, chunk) do
    :gen_tcp.send(sock, [Integer.to_string(byte_size(chunk), 16), "\r\n", chunk, "\r\n"])
  end
end
