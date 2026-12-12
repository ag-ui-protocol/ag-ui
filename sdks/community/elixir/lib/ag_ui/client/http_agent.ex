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
      HttpAgent.stream(client, fn event -> IO.inspect(event["type"]) end)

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

  A subscription made with `subscribe/1` before connecting is reused. If the
  caller has no existing subscription, this call subscribes for its duration.
  """
  @spec stream(GenServer.server(), (map() -> any()), timeout()) :: :ok | {:error, term()}
  def stream(server, callback, timeout \\ 30_000) when is_function(callback, 1) do
    token = make_ref()
    {:ok, mode} = GenServer.call(server, {:stream_subscribe, self(), token})

    try do
      stream_loop(mode, callback, timeout)
    after
      if mode == token do
        GenServer.call(server, {:stream_unsubscribe, self(), token})
        flush_stream(token)
      end
    end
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

    if subscriber.persistent do
      {:reply, {:ok, :persistent}, state}
    else
      subscriber = %{subscriber | streams: MapSet.put(subscriber.streams, token)}
      {:reply, {:ok, token}, put_in(state.subscribers[pid], subscriber)}
    end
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

    with {:ok, http_options} <- http_options(state.url, state.timeout),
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

  defp http_options("https://" <> _, timeout) do
    try do
      ssl_options = :httpc.ssl_verify_host_options(true)

      case Keyword.get(ssl_options, :cacerts, []) do
        [_ | _] -> {:ok, [timeout: timeout, autoredirect: false, ssl: ssl_options]}
        [] -> {:error, :no_trusted_ca_certificates}
      end
    catch
      _, _ -> {:error, :no_trusted_ca_certificates}
    end
  end

  defp http_options(_url, timeout), do: {:ok, [timeout: timeout, autoredirect: false]}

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

  defp stream_loop(mode, callback, timeout) do
    message =
      receive do
        {:ag_ui_event, event} when mode == :persistent -> {:event, event}
        {:ag_ui_error, reason} when mode == :persistent -> {:error, reason}
        :ag_ui_eof when mode == :persistent -> :eof
        {:ag_ui_stream, ^mode, message} -> message
      after
        timeout -> {:error, :timeout}
      end

    case message do
      {:event, %{"type" => type} = event} when type in ["RUN_FINISHED", "RUN_ERROR"] ->
        callback.(event)
        :ok

      {:event, event} ->
        callback.(event)
        stream_loop(mode, callback, timeout)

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
