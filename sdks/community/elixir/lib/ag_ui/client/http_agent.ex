defmodule AgUi.Client.HttpAgent do
  @moduledoc """
  Consumes an HTTP event stream and delivers decoded AG-UI events as maps.
  Event envelope keys are snake_case strings; application payload keys retain
  their original spelling.

  ## Example

      alias AgUi.Client.HttpAgent
      alias AgUi.Core.Types.RunAgentInput

      {:ok, client} = HttpAgent.start_link(
        url: "http://localhost:4000/ag-ui/events",
        run_input: %RunAgentInput{
          thread_id: "t1", run_id: "r1", state: %{}, messages: [],
          tools: [], context: [], forwarded_props: %{}
        }
      )

      :ok = HttpAgent.subscribe(client)
      :ok = HttpAgent.connect(client)

      receive do
        {:ag_ui_event, event} -> IO.inspect(event["type"])
        {:ag_ui_error, reason} -> IO.warn(inspect(reason))
      end

  Subscribe before connecting to retain events even from a fast response.
  Pass the client a `timeout` in milliseconds for the HTTP request. The
  timeout argument to `stream/3` is the maximum wait between events.
  HTTPS requests verify the certificate chain and hostname against the
  operating system trust store. Automatic redirects are disabled. Each SSE
  frame is limited to 1 MiB by default; configure `:max_sse_frame_bytes` when
  the application protocol requires a smaller bound.
  """

  use GenServer

  alias AgUi.Client.SSEParser
  alias AgUi.Encoder.EventEncoder

  @type option ::
          {:url, String.t()}
          | {:run_input, struct()}
          | {:headers, [{String.t(), String.t()}]}
          | {:timeout, timeout()}
          | {:max_sse_frame_bytes, pos_integer()}
          | {:auto_connect, boolean()}

  @type connection_status :: :disconnected | :connecting | :connected | :finished | :error

  defstruct [
    :url,
    :run_input,
    :headers,
    :timeout,
    :max_sse_frame_bytes,
    :conn_ref,
    :stream_handler,
    :buffer,
    :subscribers,
    :http_client,
    terminal_seen: false,
    status: :disconnected
  ]

  @doc "Starts the HTTP agent client. Connections start on `connect/1` unless `:auto_connect` is set."
  @spec start_link([option()]) :: GenServer.on_start()
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts)

  @doc """
  Subscribes the calling process. Repeated subscriptions are idempotent.
  Events arrive as `{:ag_ui_event, event}`; HTTP or transport failures arrive
  as `{:ag_ui_error, reason}`. A protocol `RUN_ERROR` is an event.
  """
  @spec subscribe(GenServer.server()) :: :ok
  def subscribe(server), do: GenServer.call(server, {:subscribe, self()})

  @doc """
  Calls the callback for each event, including `RUN_FINISHED` or `RUN_ERROR`,
  and returns `:ok` after either terminal event. Returns `{:error, reason}`
  for transport failures or `{:error, :unexpected_eof}` if the response ends
  without a terminal event.

  A subscription made with `subscribe/1` remains active independently. If the
  caller has no existing subscription, this call subscribes for its duration.
  While the callback is running, events from this client are routed through a
  client-specific stream token so subscriptions to other clients cannot be
  consumed accidentally. The callback receives events that arrive after this
  call registers its token. Earlier messages from a persistent subscription
  remain in the caller's mailbox with the documented public tuple shape.
  Persistent subscriptions continue receiving that public copy while the
  callback is active; the token gives `stream/3` an independent, client-bound
  view without consuming public messages from this or another client.
  """
  @spec stream(GenServer.server(), (map() -> any()), timeout()) :: :ok | {:error, term()}
  def stream(server, callback, timeout \\ 30_000) when is_function(callback, 1) do
    token = make_ref()
    :ok = GenServer.call(server, {:stream_subscribe, self(), token})

    run_stream(server, token, callback, timeout)
  end

  @doc """
  Registers the callback stream before opening the HTTP request.

  Use this when the callback must observe every event through the first
  `RUN_FINISHED` or `RUN_ERROR` from a fast response. Events after that
  terminal event are not delivered to the callback.
  It has the same return values as `stream/3`. A persistent subscription made
  with `subscribe/1` remains active and receives its independent public copy.
  """
  @spec connect_and_stream(GenServer.server(), (map() -> any()), timeout()) ::
          :ok | {:error, term()}
  def connect_and_stream(server, callback, timeout \\ 30_000) when is_function(callback, 1) do
    token = make_ref()

    case GenServer.call(server, {:stream_subscribe_and_connect, self(), token}) do
      :ok -> run_stream(server, token, callback, timeout)
      {:error, reason} -> cleanup_stream(server, token, {:error, reason})
    end
  end

  defp run_stream(server, token, callback, timeout) do
    result = stream_loop(token, callback, timeout)
    cleanup_stream(server, token, result)
  catch
    kind, reason ->
      cleanup_stream(server, token, :cleanup)
      :erlang.raise(kind, reason, __STACKTRACE__)
  end

  defp cleanup_stream(server, token, result) do
    try do
      GenServer.call(server, {:stream_unsubscribe, self(), token})
    catch
      :exit, _reason -> :ok
    end

    flush_stream(token)
    result
  end

  @doc "Opens the SSE request. Returns `{:error, :already_connected}` while a request is active."
  @spec connect(GenServer.server()) :: :ok | {:error, term()}
  def connect(server), do: GenServer.call(server, :connect)

  @doc "Cancels the active request. The client and its persistent subscriptions may be reused."
  @spec disconnect(GenServer.server()) :: :ok
  def disconnect(server), do: GenServer.call(server, :disconnect)

  @doc "Returns the HTTP connection status. A protocol event does not itself close the connection."
  @spec status(GenServer.server()) :: connection_status()
  def status(server), do: GenServer.call(server, :status)

  @impl true
  def init(opts) do
    max_sse_frame_bytes = Keyword.get(opts, :max_sse_frame_bytes, 1_048_576)

    state = %__MODULE__{
      url: Keyword.fetch!(opts, :url),
      run_input: Keyword.get(opts, :run_input),
      headers: Keyword.get(opts, :headers, []),
      timeout: Keyword.get(opts, :timeout, 30_000),
      max_sse_frame_bytes: max_sse_frame_bytes,
      http_client: Keyword.get(opts, :http_client, :httpc),
      buffer: SSEParser.new(max_sse_frame_bytes),
      subscribers: %{}
    }

    if Keyword.get(opts, :auto_connect, false), do: send(self(), :auto_connect)
    {:ok, state}
  end

  @impl true
  def handle_call({:subscribe, pid}, _from, state) do
    subscriber = %{subscriber(state, pid) | persistent: true}
    {:reply, :ok, put_in(state.subscribers[pid], subscriber)}
  end

  def handle_call({:stream_subscribe, pid, token}, _from, state) do
    subscriber = subscriber(state, pid)
    subscriber = %{subscriber | streams: MapSet.put(subscriber.streams, token)}
    {:reply, :ok, put_in(state.subscribers[pid], subscriber)}
  end

  def handle_call({:stream_subscribe_and_connect, pid, token}, _from, state) do
    subscriber = subscriber(state, pid)
    subscriber = %{subscriber | streams: MapSet.put(subscriber.streams, token)}
    state = put_in(state.subscribers[pid], subscriber)
    {reply, state} = start_request(state)
    {:reply, reply, state}
  end

  def handle_call({:stream_unsubscribe, pid, token}, _from, state) do
    subscriber = Map.fetch!(state.subscribers, pid)
    streams = MapSet.delete(subscriber.streams, token)

    if not subscriber.persistent and MapSet.size(streams) == 0 do
      Process.demonitor(subscriber.monitor, [:flush])
      {:reply, :ok, %{state | subscribers: Map.delete(state.subscribers, pid)}}
    else
      {:reply, :ok, put_in(state.subscribers[pid].streams, streams)}
    end
  end

  def handle_call(:connect, _from, state) do
    {reply, state} = start_request(state)
    {:reply, reply, state}
  end

  def handle_call(:disconnect, _from, state) do
    if state.conn_ref do
      state.http_client.cancel_request(state.conn_ref)
      unless state.terminal_seen, do: notify(state, {:error, :disconnected})
    end

    {:reply, :ok, reset_request(state, :disconnected)}
  end

  def handle_call(:status, _from, state), do: {:reply, state.status, state}

  @impl true
  def handle_info(:auto_connect, state) do
    {_reply, state} = start_request(state)
    {:noreply, state}
  end

  def handle_info({:http, {id, :stream_start, _headers}}, %{conn_ref: id} = state)
      when not is_nil(id) do
    {:noreply, %{state | status: :connected}}
  end

  def handle_info(
        {:http, {id, :stream_start, _headers, handler}},
        %{conn_ref: id} = state
      )
      when not is_nil(id) do
    :ok = state.http_client.stream_next(handler)
    {:noreply, %{state | stream_handler: handler, status: :connected}}
  end

  def handle_info({:http, {id, :stream, chunk}}, %{conn_ref: id} = state)
      when not is_nil(id) do
    case SSEParser.feed(state.buffer, IO.iodata_to_binary(chunk)) do
      {:error, reason, events} ->
        Enum.each(events, &notify(state, {:event, &1}))
        terminal_seen = state.terminal_seen or Enum.any?(events, &terminal?/1)
        state.http_client.cancel_request(id)
        {:noreply, fail_request(%{state | terminal_seen: terminal_seen}, reason)}

      {:error, reason} ->
        state.http_client.cancel_request(id)
        {:noreply, fail_request(state, reason)}

      {events, parser} ->
        Enum.each(events, &notify(state, {:event, &1}))
        terminal_seen = state.terminal_seen or Enum.any?(events, &terminal?/1)
        if state.stream_handler, do: :ok = state.http_client.stream_next(state.stream_handler)
        {:noreply, %{state | buffer: parser, terminal_seen: terminal_seen}}
    end
  end

  def handle_info({:http, {id, :stream_end, _headers}}, %{conn_ref: id} = state)
      when not is_nil(id) do
    unless state.terminal_seen, do: notify(state, :eof)
    {:noreply, reset_request(state, :finished)}
  end

  def handle_info({:http, {id, {:error, reason}}}, %{conn_ref: id} = state)
      when not is_nil(id) do
    {:noreply, fail_request(state, reason)}
  end

  # OTP streams 200/206 bodies to self; other HTTP statuses arrive as a full response.
  def handle_info({:http, {id, {{_, code, _}, _, _body}}}, %{conn_ref: id} = state)
      when not is_nil(id) do
    {:noreply, fail_request(state, {:http_status, code})}
  end

  def handle_info({:DOWN, ref, :process, pid, _reason}, state) do
    case state.subscribers do
      %{^pid => %{monitor: ^ref}} ->
        {:noreply, %{state | subscribers: Map.delete(state.subscribers, pid)}}

      _ ->
        {:noreply, state}
    end
  end

  # An HTTP response may already be in the mailbox when cancellation succeeds.
  def handle_info(_message, state), do: {:noreply, state}

  @impl true
  def terminate(_reason, state) do
    if state.conn_ref, do: state.http_client.cancel_request(state.conn_ref)
    :ok
  end

  defp start_request(%{conn_ref: ref} = state) when not is_nil(ref) do
    {{:error, :already_connected}, state}
  end

  defp start_request(state) do
    headers =
      [{~c"accept", ~c"text/event-stream"}, {~c"cache-control", ~c"no-cache"}] ++
        Enum.map(state.headers, fn {k, v} -> {String.to_charlist(k), String.to_charlist(v)} end)

    url = String.to_charlist(state.url)

    {method, request} =
      if state.run_input do
        {:post, {url, headers, ~c"application/json", EventEncoder.encode_json(state.run_input)}}
      else
        {:get, {url, headers}}
      end

    with {:ok, http_options} <- http_options(state.url, state.timeout, state.http_client),
         {:ok, id} <-
           state.http_client.request(method, request, http_options,
             sync: false,
             stream: {:self, :once},
             receiver: self()
           ) do
      {:ok,
       %{
         state
         | conn_ref: id,
           buffer: SSEParser.new(state.max_sse_frame_bytes),
           status: :connecting
       }}
    else
      {:error, reason} -> {{:error, reason}, fail_request(state, reason)}
    end
  end

  defp http_options(url, timeout, http_client) do
    if https_url?(url) do
      https_options(timeout, http_client)
    else
      {:ok, [timeout: timeout, autoredirect: false]}
    end
  end

  defp https_options(timeout, http_client) do
    try do
      ssl_options = ssl_verify_host_options(http_client)

      case Keyword.get(ssl_options, :cacerts, []) do
        [_ | _] -> {:ok, [timeout: timeout, autoredirect: false, ssl: ssl_options]}
        [] -> {:error, :no_trusted_ca_certificates}
      end
    catch
      _, _ -> {:error, :no_trusted_ca_certificates}
    end
  end

  defp https_url?(url) do
    case URI.parse(url) do
      %URI{scheme: scheme} when is_binary(scheme) -> String.downcase(scheme) == "https"
      _ -> false
    end
  end

  # `:httpc.ssl_verify_host_options/1` was added in OTP 25.1. Keep the same
  # peer, CA and HTTPS hostname verification on OTP 25.0, which is still in
  # the package's supported OTP 25 range.
  defp ssl_verify_host_options(http_client) do
    if Code.ensure_loaded?(http_client) and
         function_exported?(http_client, :ssl_verify_host_options, 1) do
      apply(http_client, :ssl_verify_host_options, [true])
    else
      [
        verify: :verify_peer,
        cacerts: :public_key.cacerts_get(),
        customize_hostname_check: [
          match_fun: :public_key.pkix_verify_hostname_match_fun(:https)
        ]
      ]
    end
  end

  defp fail_request(state, reason) do
    notify(state, {:error, reason})
    reset_request(state, :error)
  end

  defp reset_request(state, status) do
    %{
      state
      | conn_ref: nil,
        stream_handler: nil,
        buffer: SSEParser.new(state.max_sse_frame_bytes),
        terminal_seen: false,
        status: status
    }
  end

  defp terminal?(%{"type" => type}), do: type in ["RUN_FINISHED", "RUN_ERROR"]
  defp terminal?(_event), do: false

  defp subscriber(state, pid) do
    Map.get_lazy(state.subscribers, pid, fn ->
      %{monitor: Process.monitor(pid), persistent: false, streams: MapSet.new()}
    end)
  end

  defp notify(state, message) do
    Enum.each(state.subscribers, fn {pid, subscriber} ->
      if subscriber.persistent, do: send(pid, public_message(message))

      Enum.each(subscriber.streams, fn token ->
        send(pid, {:ag_ui_stream, token, message})
      end)
    end)
  end

  defp public_message({:event, event}), do: {:ag_ui_event, event}
  defp public_message({:error, reason}), do: {:ag_ui_error, reason}
  defp public_message(:eof), do: :ag_ui_eof

  defp stream_loop(token, callback, timeout) do
    message =
      receive do
        {:ag_ui_stream, ^token, message} -> message
      after
        timeout -> {:error, :timeout}
      end

    case message do
      {:event, %{"type" => type} = event} when type in ["RUN_FINISHED", "RUN_ERROR"] ->
        callback.(event)
        :ok

      {:event, event} ->
        callback.(event)
        stream_loop(token, callback, timeout)

      {:error, reason} ->
        {:error, reason}

      :eof ->
        {:error, :unexpected_eof}
    end
  end

  defp flush_stream(token) do
    receive do
      {:ag_ui_stream, ^token, _} -> flush_stream(token)
    after
      0 -> :ok
    end
  end
end
