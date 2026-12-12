defmodule AgUi.Transport.ChannelTest do
  use ExUnit.Case, async: true
  import Phoenix.ChannelTest

  alias AgUi.Core.Events.{RunStarted, TextMessageContent}
  alias AgUi.Transport.SSE
  alias Phoenix.Socket.Message

  defmodule Endpoint do
    def config(:pubsub_server), do: AgUi.Transport.ChannelTest.PubSub
  end

  defmodule HostChannel do
    use AgUi.Transport.Channel
  end

  defmodule UserSocket do
    use Phoenix.Socket
    channel("ag_ui:*", AgUi.Transport.ChannelTest.HostChannel)

    @impl true
    def connect(_, socket, _), do: {:ok, socket}
    @impl true
    def id(_), do: nil
  end

  @endpoint Endpoint
  @pubsub AgUi.Transport.ChannelTest.PubSub

  setup do
    start_supervised!({Phoenix.PubSub, name: @pubsub})
    :ok
  end

  test "ordinary events reach only their published thread or agent, exactly once" do
    topics = ["ag_ui:thread:a", "ag_ui:thread:b", "ag_ui:agent:a", "ag_ui:events"]

    for topic <- topics do
      assert {:ok, _, _} = join(socket(UserSocket), topic)
    end

    for topic <- topics do
      msg = %TextMessageContent{message_id: "m", delta: topic}
      assert :ok = SSE.broadcast(@pubsub, topic, msg)
      assert_receive %Message{topic: ^topic, event: "ag_ui_event", payload: %{data: json}}
      assert Jason.decode!(json)["delta"] == topic
    end

    refute_receive %Message{event: "ag_ui_event"}
  end

  test "the global legacy filter and scoped event kind filters still apply" do
    assert {:ok, _, _} = join(socket(UserSocket), "ag_ui:events", %{"agent_id" => "a"})

    assert {:ok, _, _} =
             join(socket(UserSocket), "ag_ui:agent:a", %{
               "event_types" => ["TEXT_MESSAGE_CONTENT"]
             })

    assert :ok =
             SSE.broadcast_local(@pubsub, "ag_ui:events", %RunStarted{thread_id: "b", run_id: "b"})

    assert :ok =
             SSE.broadcast_local(@pubsub, "ag_ui:events", %RunStarted{thread_id: "t", run_id: "a"})

    assert_receive %Message{topic: "ag_ui:events", payload: %{data: json}}
    assert Jason.decode!(json)["runId"] == "a"
    event = %RunStarted{thread_id: "t", run_id: "a"}
    assert :ok = SSE.broadcast_local(@pubsub, "ag_ui:agent:a", event)
    refute_receive %Message{event: "ag_ui_event"}
  end
end
