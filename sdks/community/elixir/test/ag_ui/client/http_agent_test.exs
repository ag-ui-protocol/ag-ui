defmodule AgUi.Client.HttpAgentTest do
  use ExUnit.Case, async: true

  alias AgUi.Client.HttpAgent
  alias AgUi.Core.Types.{RunAgentInput, UserMessage}

  # Uses the actual :httpc callback contract. The tests choose when HTTP
  # headers, body chunks, completion and failures are delivered to the owner.
  defmodule FixtureHTTP do
    def request(method, request, http_options, options) do
      id = make_ref()
      owner = fixture_owner(elem(request, 0))
      Process.put({__MODULE__, id}, owner)
      send(owner, {:request, self(), id, method, request, http_options, options})

      if List.keymember?(elem(request, 1), ~c"x-reject", 0) do
        {:error, :invalid_request}
      else
        {:ok, id}
      end
    end

    def cancel_request(id) do
      if owner = Process.delete({__MODULE__, id}), do: send(owner, {:cancelled, id})
      :ok
    end

    def stream_next(handler) do
      send(handler, :next)
      :ok
    end

    defp fixture_owner(url) do
      url
      |> List.to_string()
      |> URI.parse()
      |> Map.fetch!(:path)
      |> String.trim_leading("/")
      |> String.to_charlist()
      |> :erlang.list_to_pid()
    end
  end

  defp client(opts \\ []) do
    url = "http://fixture/" <> List.to_string(:erlang.pid_to_list(self()))
    start_supervised!({HttpAgent, [url: url, http_client: FixtureHTTP] ++ opts})
  end

  defp connect(client) do
    assert :ok = HttpAgent.connect(client)
    assert_receive {:request, ^client, id, _, _, _, _}
    id
  end

  defp chunk(client, id, frame), do: send(client, {:http, {id, :stream, frame}})
  defp finish(client, id), do: send(client, {:http, {id, :stream_end, []}})

  test "POST sends a UTF-8 JSON binary with typed wire fields and uses the configured timeout" do
    payload = %{"snake_case" => [nil, "雪"]}

    input = %RunAgentInput{
      thread_id: "t1",
      run_id: "r1",
      state: payload,
      messages: [%UserMessage{id: "m", content: "👋 café"}],
      tools: [],
      context: [],
      forwarded_props: nil
    }

    client = client(run_input: input, timeout: 91, headers: [{"x-fixture", "ok"}])
    assert :ok = HttpAgent.connect(client)

    assert_receive {:request, ^client, _id, :post, {_, headers, ~c"application/json", body},
                    http_opts, request_opts}

    assert {~c"x-fixture", ~c"ok"} in headers
    assert {~c"accept", ~c"text/event-stream"} in headers
    assert is_binary(body)

    decoded = Jason.decode!(body)

    assert %{
             "threadId" => "t1",
             "runId" => "r1",
             "state" => ^payload,
             "messages" => [%{"content" => "👋 café"}]
           } = decoded

    refute Map.has_key?(decoded, "forwardedProps")

    assert http_opts[:timeout] == 91
    assert http_opts[:autoredirect] == false
    assert request_opts[:sync] == false
    assert request_opts[:stream] == {:self, :once}
    assert request_opts[:receiver] == client
  end

  test "HTTPS fallback verifies the peer and hostname using a nonempty trusted CA store" do
    url = "https://fixture/" <> List.to_string(:erlang.pid_to_list(self()))
    client = start_supervised!({HttpAgent, url: url, http_client: FixtureHTTP})

    assert :ok = HttpAgent.connect(client)
    assert_receive {:request, ^client, _id, :get, _, http_opts, _}

    assert http_opts[:autoredirect] == false

    assert [verify: :verify_peer, cacerts: [_ | _] = cacerts] =
             Keyword.take(http_opts[:ssl], [:verify, :cacerts])

    assert length(cacerts) > 0
    assert is_list(http_opts[:ssl][:customize_hostname_check])
  end

  test "mixed-case HTTPS schemes still enable peer and hostname verification" do
    url = "HtTpS://fixture/" <> List.to_string(:erlang.pid_to_list(self()))
    client = start_supervised!({HttpAgent, url: url, http_client: FixtureHTTP})

    assert :ok = HttpAgent.connect(client)
    assert_receive {:request, ^client, _id, :get, _, http_opts, _}
    assert http_opts[:ssl][:verify] == :verify_peer
    assert [_ | _] = http_opts[:ssl][:cacerts]
    assert is_list(http_opts[:ssl][:customize_hostname_check])
  end

  test "delivers joined data as it arrives across CR, LF and CRLF before HTTP completion" do
    client = client()
    :ok = HttpAgent.subscribe(client)
    id = connect(client)
    assert HttpAgent.status(client) == :connecting
    send(client, {:http, {id, :stream_start, []}})
    assert HttpAgent.status(client) == :connected

    for part <- [
          "\uFEFF:heartbeat\r",
          "\nevent: ignored\n",
          ~s(data:{"type":"CUSTOM",) <> "\r",
          "\n",
          ~s(data: "value":{"snake_case":null}) <> "\n",
          "data:}\r",
          "\n\r",
          "\n"
        ] do
      chunk(client, id, part)
    end

    assert_receive {:ag_ui_event, %{"type" => "CUSTOM", "value" => %{"snake_case" => nil}}}
    assert HttpAgent.status(client) == :connected
    parent = self()
    task = Task.async(fn -> HttpAgent.stream(client, &send(parent, {:callback, &1}), 300) end)
    assert_subscribed(client, task.pid)
    chunk(client, id, ~s(data:{"type":"RUN_FINISHED"}) <> "\r\r")

    assert :ok = Task.await(task)
    assert_receive {:callback, %{"type" => "RUN_FINISHED"}}

    finish(client, id)
    assert HttpAgent.status(client) == :finished
    refute_received :ag_ui_eof
  end

  test "an active request is exclusive and stale chunks, failures and completions cannot affect a replacement" do
    client = client()
    :ok = HttpAgent.subscribe(client)
    :ok = HttpAgent.subscribe(client)
    first = connect(client)
    assert {:error, :already_connected} = HttpAgent.connect(client)
    refute_received {:request, _, _, _, _, _, _}
    chunk(client, first, ~s(data:{"type":"OLD"))

    assert :ok = HttpAgent.disconnect(client)
    assert_receive {:cancelled, ^first}
    assert_receive {:ag_ui_error, :disconnected}
    assert Process.alive?(client)
    assert HttpAgent.status(client) == :disconnected
    second = connect(client)
    send(client, {:http, {first, :stream_start, []}})
    chunk(client, first, "}\n\n")
    send(client, {:http, {first, {:error, :closed}}})
    finish(client, first)
    assert HttpAgent.status(client) == :connecting
    refute_received {:ag_ui_event, _}
    refute_received {:ag_ui_error, _}

    send(client, {:http, {second, :stream_start, []}})
    chunk(client, second, "data:{\"type\":\"NEW\"}\n\n")
    assert HttpAgent.status(client) == :connected
    assert_receive {:ag_ui_event, %{"type" => "NEW"}}
    refute_received {:ag_ui_event, _}

    GenServer.stop(client)
    assert_receive {:cancelled, ^second}
  end

  test "both protocol terminal events end a stream and leave an independent subscription active" do
    client = client()
    :ok = HttpAgent.subscribe(client)

    for terminal <- ["RUN_ERROR", "RUN_FINISHED"] do
      id = connect(client)
      parent = self()
      task = Task.async(fn -> HttpAgent.stream(client, &send(parent, {:callback, &1}), 300) end)
      assert_subscribed(client, task.pid)
      chunk(client, id, ~s(data:{"type":"#{terminal}"}) <> "\n\n")
      finish(client, id)
      assert :ok = Task.await(task)
      assert_receive {:callback, %{"type" => ^terminal}}
      assert HttpAgent.status(client) == :finished
    end
  end

  test "connect_and_stream registers its callback before a fast response can arrive" do
    client = client()
    :ok = HttpAgent.subscribe(client)
    parent = self()

    task =
      Task.async(fn ->
        HttpAgent.connect_and_stream(client, &send(parent, {:callback, &1}), 300)
      end)

    assert_receive {:request, ^client, id, _, _, _, _}
    chunk(client, id, "data:{\"type\":\"RUN_FINISHED\"}\n\n")
    finish(client, id)

    assert :ok = Task.await(task)
    assert_receive {:callback, %{"type" => "RUN_FINISHED"}}
    assert_receive {:ag_ui_event, %{"type" => "RUN_FINISHED"}}
  end

  test "stream cleanup preserves its result when the callback stops the client" do
    client = client()
    id = connect(client)
    parent = self()

    task =
      Task.async(fn ->
        HttpAgent.stream(
          client,
          fn event ->
            send(parent, {:callback, event})
            GenServer.stop(client)
          end,
          300
        )
      end)

    assert_subscribed(client, task.pid)
    chunk(client, id, "data:{\"type\":\"RUN_FINISHED\"}\n\n")

    assert :ok = Task.await(task)
    assert_receive {:callback, %{"type" => "RUN_FINISHED"}}
  end

  test "HTTP failures, transport failures and premature EOF return distinct reasons" do
    client = client()
    :ok = HttpAgent.subscribe(client)

    id = connect(client)
    task = Task.async(fn -> HttpAgent.stream(client, &flunk(inspect(&1)), 300) end)
    assert_subscribed(client, task.pid)
    send(client, {:http, {id, {{~c"HTTP/1.1", 403, ~c"Forbidden"}, [], "bad"}}})
    assert {:error, {:http_status, 403}} = Task.await(task)
    assert HttpAgent.status(client) == :error

    id = connect(client)
    task = Task.async(fn -> HttpAgent.stream(client, &flunk(inspect(&1)), 300) end)
    assert_subscribed(client, task.pid)
    send(client, {:http, {id, {:error, :econnreset}}})
    assert {:error, :econnreset} = Task.await(task)
    assert HttpAgent.status(client) == :error

    id = connect(client)
    task = Task.async(fn -> HttpAgent.stream(client, &flunk(inspect(&1)), 300) end)
    assert_subscribed(client, task.pid)
    chunk(client, id, "data:{\"type\":\"RUN_FINISHED\"}\n")
    finish(client, id)
    assert {:error, :unexpected_eof} = Task.await(task)
    assert HttpAgent.status(client) == :finished
  end

  test "a synchronous request rejection is delivered to persistent subscribers" do
    client = client(headers: [{"x-reject", "true"}])
    :ok = HttpAgent.subscribe(client)
    assert {:error, :invalid_request} = HttpAgent.connect(client)
    assert_receive {:ag_ui_error, :invalid_request}
    assert HttpAgent.status(client) == :error
  end

  test "an oversized SSE frame cancels the request and reports a bounded parser error" do
    client = client(max_sse_frame_bytes: 16)
    :ok = HttpAgent.subscribe(client)
    id = connect(client)

    chunk(client, id, "data:" <> :binary.copy("x", 12))

    assert_receive {:cancelled, ^id}
    assert_receive {:ag_ui_error, :sse_frame_too_large}
    assert HttpAgent.status(client) == :error
  end

  test "a temporary subscription removes its monitor/messages when the callback raises or times out" do
    client = client()
    id = connect(client)
    parent = self()

    task =
      Task.async(fn ->
        assert_raise RuntimeError, "bad callback", fn ->
          HttpAgent.stream(
            client,
            fn event ->
              send(parent, {:seen, event})
              raise "bad callback"
            end,
            2_000
          )
        end

        assert {:error, :timeout} = HttpAgent.stream(client, &flunk(inspect(&1)), 0)
        send(parent, :cleaned)

        receive do
          :verify ->
            refute_received {:ag_ui_stream, _, _}
            refute_received {:ag_ui_event, _}
        end
      end)

    assert_subscribed(client, task.pid)
    chunk(client, id, "data:{\"type\":\"CUSTOM\"}\n\ndata:{\"type\":\"SECOND\"}\n\n")
    assert_receive {:seen, %{"type" => "CUSTOM"}}, 2_000
    assert_receive :cleaned, 2_000
    refute monitored?(client, task.pid)
    chunk(client, id, "data:{\"type\":\"LATER\"}\n\n")
    HttpAgent.status(client)
    send(task.pid, :verify)
    Task.await(task)
  end

  test "stream-created subscriptions return promptly on terminal, disconnect and transport failure" do
    client = client()

    for {frame, result} <- [
          {:data, :ok},
          {:disconnect, {:error, :disconnected}},
          {:failure, {:error, :econnrefused}}
        ] do
      id = connect(client)
      task = Task.async(fn -> HttpAgent.stream(client, fn _ -> :ok end, 2_000) end)
      assert_subscribed(client, task.pid)

      case frame do
        :data ->
          chunk(client, id, "data:{\"type\":\"RUN_ERROR\"}\n\n")
          finish(client, id)

        :disconnect ->
          HttpAgent.disconnect(client)

        :failure ->
          send(client, {:http, {id, {:error, :econnrefused}}})
      end

      assert Task.await(task) == result
      refute monitored?(client, task.pid)
    end
  end

  test "a persistent stream consumes only events from its selected client" do
    first = client()

    second =
      start_supervised!(%{
        id: make_ref(),
        start:
          {HttpAgent, :start_link,
           [
             [
               url: "http://fixture/" <> List.to_string(:erlang.pid_to_list(self())),
               http_client: FixtureHTTP
             ]
           ]}
      })

    :ok = HttpAgent.subscribe(first)
    :ok = HttpAgent.subscribe(second)
    first_id = connect(first)
    second_id = connect(second)
    chunk(first, first_id, "data:{\"type\":\"CUSTOM\",\"source\":\"first-before\"}\n\n")
    assert HttpAgent.status(first) == :connecting

    parent = self()

    producer =
      Task.async(fn ->
        assert_streaming(first, parent)
        chunk(second, second_id, "data:{\"type\":\"RUN_FINISHED\",\"source\":\"second\"}\n\n")

        chunk(
          first,
          first_id,
          "data:{\"type\":\"RUN_FINISHED\",\"source\":\"first\"}\n\n" <>
            "data:{\"type\":\"CUSTOM\",\"source\":\"first-after-terminal\"}\n\n"
        )
      end)

    assert :ok =
             HttpAgent.stream(
               first,
               fn event -> send(self(), {:first_callback, event}) end,
               2_000
             )

    Task.await(producer)
    assert_receive {:first_callback, %{"source" => "first"}}
    assert_receive {:ag_ui_event, %{"source" => "first-before"}}
    assert_receive {:ag_ui_event, %{"source" => "second"}}
    assert_receive {:ag_ui_event, %{"source" => "first"}}
    assert_receive {:ag_ui_event, %{"source" => "first-after-terminal"}}
  end

  defp assert_subscribed(client, pid, tries \\ 100)
  defp assert_subscribed(_client, _pid, 0), do: flunk("subscription was not registered")

  defp assert_subscribed(client, pid, tries) do
    if monitored?(client, pid) do
      :ok
    else
      Process.sleep(5)
      assert_subscribed(client, pid, tries - 1)
    end
  end

  defp assert_streaming(client, pid, tries \\ 100)
  defp assert_streaming(_client, _pid, 0), do: flunk("stream token was not registered")

  defp assert_streaming(client, pid, tries) do
    state = :sys.get_state(client)

    streams = get_in(state.subscribers, [pid, :streams])

    if streams && MapSet.size(streams) > 0 do
      :ok
    else
      Process.sleep(5)
      assert_streaming(client, pid, tries - 1)
    end
  end

  defp monitored?(client, pid) do
    {:monitors, monitors} = Process.info(client, :monitors)
    {:process, pid} in monitors
  end
end
