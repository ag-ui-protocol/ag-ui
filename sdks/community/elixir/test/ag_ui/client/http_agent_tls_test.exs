defmodule AgUi.Client.HttpAgentTLSTest do
  use ExUnit.Case, async: false

  alias AgUi.Client.HttpAgent

  # Keep the same opt-out contract as the plain TCP loopback test because this
  # module also opens a local listener.
  @moduletag :loopback
  if System.get_env("AG_UI_SKIP_LOOPBACK") == "1" do
    @moduletag skip: "AG_UI_SKIP_LOOPBACK=1: host cannot open a loopback listener"
  end

  @fixtures Path.expand("../../fixtures/tls", __DIR__)
  @ca Path.join(@fixtures, "ca-cert.pem")
  @cert Path.join(@fixtures, "localhost-cert.pem")
  @key Path.join(@fixtures, "localhost-key.pem")

  setup_all do
    {:ok, _} = Application.ensure_all_started(:inets)
    {:ok, _} = Application.ensure_all_started(:ssl)
    on_exit(fn -> :ok = :public_key.cacerts_load() end)
    :ok
  end

  test "HTTPS accepts a matching trusted peer and rejects a mismatched hostname or unknown CA" do
    :ok = :public_key.cacerts_load(@ca)
    assert :ok = request("localhost", :success)

    :ok = :public_key.cacerts_load(@ca)
    assert {:error, mismatch} = request("127.0.0.1", :failure)
    assert inspect(mismatch) =~ "hostname_check_failed"

    :ok = :public_key.cacerts_load()
    assert {:error, unknown_ca} = request("localhost", :failure)
    assert inspect(unknown_ca) =~ "unknown_ca"
  end

  defp request(host, expected) do
    {:ok, listener} =
      :ssl.listen(0,
        certfile: String.to_charlist(@cert),
        keyfile: String.to_charlist(@key),
        mode: :binary,
        active: false,
        reuseaddr: true
      )

    {:ok, {_address, port}} = :ssl.sockname(listener)
    peer = Task.async(fn -> serve_once(listener) end)

    client =
      start_supervised!(
        {HttpAgent, url: "https://#{host}:#{port}/events", timeout: 2_000},
        id: {HttpAgent, make_ref()}
      )

    :ok = HttpAgent.subscribe(client)
    :ok = HttpAgent.connect(client)

    result =
      receive do
        {:ag_ui_event, %{"type" => "RUN_FINISHED"}} -> :ok
        {:ag_ui_error, reason} -> {:error, reason}
      after
        3_000 -> flunk("TLS request did not complete")
      end

    if expected == :success, do: assert(result == :ok), else: assert(match?({:error, _}, result))
    Task.await(peer, 3_000)
    :ssl.close(listener)
    result
  end

  defp serve_once(listener) do
    with {:ok, transport} <- :ssl.transport_accept(listener, 2_000),
         {:ok, socket} <- :ssl.handshake(transport, 2_000),
         {:ok, _request} <- receive_headers(socket, "") do
      body = "data:{\"type\":\"RUN_FINISHED\"}\n\n"

      :ssl.send(socket, [
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream\r\n",
        "Content-Length: ",
        Integer.to_string(byte_size(body)),
        "\r\nConnection: close\r\n\r\n",
        body
      ])

      :ssl.close(socket)
    else
      {:error, _reason} -> :ok
    end
  end

  defp receive_headers(socket, acc) do
    if String.contains?(acc, "\r\n\r\n") do
      {:ok, acc}
    else
      case :ssl.recv(socket, 0, 2_000) do
        {:ok, bytes} -> receive_headers(socket, acc <> bytes)
        error -> error
      end
    end
  end
end
