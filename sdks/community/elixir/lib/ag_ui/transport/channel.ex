defmodule AgUi.Transport.Channel do
  @moduledoc """
  Phoenix Channel transport for AG-UI. Define a concrete channel and register
  that module in your application's socket:

      defmodule MyAppWeb.AgentChannel do
        use AgUi.Transport.Channel
      end

      # In MyAppWeb.UserSocket:
      channel "ag_ui:*", MyAppWeb.AgentChannel

  The socket's joined topic is the PubSub routing key. Publish each event to the
  audience that should receive it; individual text, tool and state events do not
  need to carry an agent or thread ID.

      alias AgUi.Transport.SSE
      SSE.broadcast(MyApp.PubSub, "ag_ui:thread:" <> thread_id, event)
      SSE.broadcast(MyApp.PubSub, "ag_ui:agent:" <> agent_id, event)

  Publish to `"ag_ui:events"` for global subscribers. Joining a scoped topic
  never subscribes the channel to the global feed. The host is responsible for
  authorizing joins according to its access policy, including the global feed.

      // JavaScript
      const channel = socket.channel("ag_ui:thread:" + threadId, {})
      channel.on("ag_ui_event", ({data}) => console.log(JSON.parse(data)))
      channel.join()
  """

  @doc false
  defmacro __using__(_opts) do
    quote do
      use Phoenix.Channel
      alias AgUi.Encoder.EventEncoder

      @impl true
      def join("ag_ui:events", params, socket) do
        {:ok, assign(socket, :ag_ui_filter, build_filter(params))}
      end

      def join("ag_ui:agent:" <> id, params, socket) when id != "" do
        {:ok, assign(socket, :ag_ui_filter, type_filter(params))}
      end

      def join("ag_ui:thread:" <> id, params, socket) when id != "" do
        {:ok, assign(socket, :ag_ui_filter, type_filter(params))}
      end

      def join(_topic, _params, _socket), do: {:error, %{reason: "unknown AG-UI topic"}}

      # Phoenix already subscribes this process to its joined socket topic.
      @impl true
      def handle_info({:ag_ui_event, event}, socket) do
        if socket.assigns.ag_ui_filter.(event) do
          json = EventEncoder.encode_json(event)
          Phoenix.Channel.push(socket, "ag_ui_event", %{data: json, type: event.type})
        end

        {:noreply, socket}
      end

      # On the global feed, preserve the legacy field-based lifecycle filter.
      # Scoped topics route all event families, including those without such IDs.
      defp build_filter(%{"agent_id" => id} = params) when is_binary(id) do
        allowed_type = type_filter(params)

        fn event ->
          allowed_type.(event) and
            (Map.get(event, :run_id) == id or Map.get(event, :thread_id) == id)
        end
      end

      defp build_filter(params), do: type_filter(params)

      defp type_filter(%{"event_types" => types}) when is_list(types) do
        allowed = MapSet.new(types)
        fn event -> MapSet.member?(allowed, event.type) end
      end

      defp type_filter(_params), do: fn _event -> true end

      defoverridable join: 3, handle_info: 2
    end
  end
end
