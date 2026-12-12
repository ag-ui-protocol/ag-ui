defmodule AgUi do
  @moduledoc """
  AG-UI -- Elixir SDK for the Agent-User Interaction Protocol.

  AG-UI is an open, lightweight, event-based protocol that standardizes
  how AI agents connect to user-facing applications. This SDK provides:

  - `AgUi.Core.Types` -- Message types, tool calls, and agent input structs
  - `AgUi.Core.Events` -- All 30+ AG-UI event types as Elixir structs
  - `AgUi.Encoder.EventEncoder` -- SSE and JSON encoding/decoding

  ## Quick Start

      alias AgUi.Core.Events
      alias AgUi.Encoder.EventEncoder

      events = [
        %Events.RunStarted{thread_id: "t1", run_id: "r1"},
        %Events.TextMessageStart{message_id: "m1", role: "assistant"},
        %Events.TextMessageContent{message_id: "m1", delta: "Hello!"},
        %Events.TextMessageEnd{message_id: "m1"},
        %Events.RunFinished{thread_id: "t1", run_id: "r1"}
      ]

      Enum.map_join(events, &EventEncoder.encode/1)

  ## Protocol Version

  This SDK implements the AG-UI protocol as defined at
  github.com/ag-ui-protocol/ag-ui.
  """

  @doc "Returns the SDK version."
  @spec version() :: String.t()
  def version, do: "0.1.0"
end
