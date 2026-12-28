defmodule AgUi.Encoder.EventEncoderTest do
  use ExUnit.Case, async: true

  alias AgUi.Encoder.EventEncoder
  alias AgUi.Core.Events.{RunStarted, TextMessageContent, RunFinished, Custom}

  describe "encode/1" do
    test "encodes RunStarted to SSE format" do
      event = %RunStarted{thread_id: "t1", run_id: "r1"}
      result = EventEncoder.encode(event)

      assert String.starts_with?(result, "data: ")
      assert String.ends_with?(result, "\n\n")

      # Parse the JSON portion
      json = result |> String.trim_leading("data: ") |> String.trim()
      {:ok, decoded} = Jason.decode(json)

      assert decoded["type"] == "RUN_STARTED"
      assert decoded["threadId"] == "t1"
      assert decoded["runId"] == "r1"
      # nil values should be excluded
      refute Map.has_key?(decoded, "parentRunId")
      refute Map.has_key?(decoded, "timestamp")
    end

    test "encodes TextMessageContent with camelCase keys" do
      event = %TextMessageContent{message_id: "m1", delta: "Hello world"}
      result = EventEncoder.encode(event)
      json = result |> String.trim_leading("data: ") |> String.trim()
      {:ok, decoded} = Jason.decode(json)

      assert decoded["messageId"] == "m1"
      assert decoded["delta"] == "Hello world"
    end

    test "encodes RunFinished with optional result" do
      event = %RunFinished{thread_id: "t1", run_id: "r1", result: %{"summary" => "ok"}}
      result = EventEncoder.encode(event)
      json = result |> String.trim_leading("data: ") |> String.trim()
      {:ok, decoded} = Jason.decode(json)

      assert decoded["result"] == %{"summary" => "ok"}
    end

    test "encodes Custom event" do
      event = %Custom{name: "my_event", value: [1, 2, 3]}
      result = EventEncoder.encode(event)
      json = result |> String.trim_leading("data: ") |> String.trim()
      {:ok, decoded} = Jason.decode(json)

      assert decoded["type"] == "CUSTOM"
      assert decoded["name"] == "my_event"
      assert decoded["value"] == [1, 2, 3]
    end
  end

  describe "encode_json/1" do
    test "returns JSON string without SSE framing" do
      event = %RunStarted{thread_id: "t1", run_id: "r1"}
      result = EventEncoder.encode_json(event)

      refute String.starts_with?(result, "data: ")
      {:ok, decoded} = Jason.decode(result)
      assert decoded["type"] == "RUN_STARTED"
    end
  end

  describe "decode_json/1" do
    test "decodes camelCase JSON to snake_case map" do
      json = ~s({"type":"RUN_STARTED","threadId":"t1","runId":"r1"})
      {:ok, decoded} = EventEncoder.decode_json(json)

      assert decoded["type"] == "RUN_STARTED"
      assert decoded["thread_id"] == "t1"
      assert decoded["run_id"] == "r1"
    end

    test "returns error for invalid JSON" do
      assert {:error, _} = EventEncoder.decode_json("not json")
    end
  end

  describe "protocol serialization regression" do
    alias AgUi.Core.Events.{MessagesSnapshot, Raw, StateSnapshot, StateDelta}

    alias AgUi.Core.Types.{
      AssistantMessage,
      BinaryInputContent,
      Context,
      FunctionCall,
      RunAgentInput,
      Tool,
      ToolCall,
      ToolMessage,
      UserMessage
    }

    test "rejects every non-object JSON root" do
      for json <- ["null", "true", "false", "42", "1.5", "[]", ~s("hello")] do
        assert {:error, :expected_json_object} = EventEncoder.decode_json(json)
      end
    end

    test "keeps decoder keys as strings and nested payloads unchanged" do
      json = ~s({"type":"CUSTOM","value":{"snake_case":null,"camelCase":1}})

      assert {:ok, %{"type" => "CUSTOM", "value" => value}} =
               EventEncoder.decode_json(json)

      assert value == %{"snake_case" => nil, "camelCase" => 1}
    end

    test "encodes nested messages and function calls" do
      call = %ToolCall{
        id: "tc1",
        function: %FunctionCall{name: "lookup", arguments: "{}"},
        encrypted_value: "ciphertext"
      }

      event = %MessagesSnapshot{
        messages: [
          %AssistantMessage{id: "m1", tool_calls: [call]},
          %ToolMessage{id: "m2", tool_call_id: "tc1", content: "ok"},
          %UserMessage{
            id: "m3",
            content: [
              %BinaryInputContent{mime_type: "image/png", url: "https://example.com/a.png"}
            ]
          }
        ]
      }

      assert %{"messages" => [assistant, tool, user]} =
               event |> EventEncoder.encode_json() |> Jason.decode!()

      assert assistant["toolCalls"] == [
               %{
                 "id" => "tc1",
                 "type" => "function",
                 "function" => %{"name" => "lookup", "arguments" => "{}"},
                 "encryptedValue" => "ciphertext"
               }
             ]

      refute Map.has_key?(assistant, "content")
      assert tool["toolCallId"] == "tc1"
      assert [%{"mimeType" => "image/png"}] = user["content"]
    end

    test "encodes run input directly and nested in RunStarted" do
      payload = %{"snake_case" => nil, "camelCase" => [%{"nested_key" => 1}]}

      input = %RunAgentInput{
        thread_id: "t1",
        run_id: "r1",
        parent_run_id: "r0",
        state: payload,
        messages: [%UserMessage{id: "m1", content: "hello"}],
        tools: [%Tool{name: "lookup", description: "Lookup", parameters: payload}],
        context: [%Context{description: "test", value: "context"}],
        forwarded_props: payload
      }

      direct = input |> EventEncoder.encode_json() |> Jason.decode!()

      assert direct["threadId"] == "t1"
      assert direct["runId"] == "r1"
      assert direct["parentRunId"] == "r0"
      assert direct["state"] == payload
      assert direct["forwardedProps"] == payload
      assert [%{"parameters" => ^payload}] = direct["tools"]
      assert [%{"role" => "user", "content" => "hello"}] = direct["messages"]
      assert [%{"description" => "test", "value" => "context"}] = direct["context"]

      event = %RunStarted{thread_id: "t1", run_id: "r1", input: input}
      assert %{"input" => ^direct} = event |> EventEncoder.encode_json() |> Jason.decode!()
      assert EventEncoder.encode(event) == "data: #{EventEncoder.encode_json(event)}\n\n"
    end

    test "omits optional nil run input fields that are non-null when present" do
      input = %RunAgentInput{
        thread_id: "t1",
        run_id: "r1",
        state: nil,
        messages: [],
        tools: [],
        context: [],
        forwarded_props: nil
      }

      decoded = input |> EventEncoder.encode_json() |> Jason.decode!()
      refute Map.has_key?(decoded, "state")
      refute Map.has_key?(decoded, "forwardedProps")
      refute Map.has_key?(decoded, "parentRunId")
    end

    test "loads an unloaded protocol struct module before inspecting its fields" do
      module = AgUi.Core.Types.EventEncoderLazyFixture

      [{^module, beam}] =
        Code.compile_string("""
        defmodule #{inspect(module)} do
          defstruct [:snake_case]
        end
        """)

      fixture = struct(module, snake_case: "value")

      fixture_dir =
        Path.join(System.tmp_dir!(), "ag_ui_encoder_#{System.unique_integer([:positive])}")

      beam_path = Path.join(fixture_dir, "Elixir.AgUi.Core.Types.EventEncoderLazyFixture.beam")
      File.mkdir_p!(fixture_dir)
      File.write!(beam_path, beam)
      true = :code.add_patha(String.to_charlist(fixture_dir))

      try do
        :code.purge(module)
        :code.delete(module)
        refute Code.loaded?(module)

        assert %{"value" => %{"snakeCase" => "value"}} =
                 %Custom{name: "lazy", value: fixture}
                 |> EventEncoder.encode_json()
                 |> Jason.decode!()

        assert Code.loaded?(module)
      after
        :code.del_path(String.to_charlist(fixture_dir))
        File.rm_rf!(fixture_dir)
      end
    end

    test "preserves arbitrary map keys and nulls across application payloads" do
      payload = %{"snake_case" => nil, "camelCase" => %{"01" => [nil, false]}}

      events = [
        {%StateSnapshot{snapshot: payload}, "snapshot", payload},
        {%StateDelta{delta: [%{"op" => "add", "path" => "/x", "value" => payload}]}, "delta",
         [%{"op" => "add", "path" => "/x", "value" => payload}]},
        {%RunFinished{thread_id: "t1", run_id: "r1", result: payload}, "result", payload},
        {%Custom{name: "test", value: payload}, "value", payload}
      ]

      for {event, field, expected} <- events do
        assert event |> EventEncoder.encode_json() |> Jason.decode!() |> Map.fetch!(field) ==
                 expected
      end
    end

    test "keeps required null payloads in JSON and SSE, without emitting optional nulls" do
      for {event, field} <- [
            {%Custom{name: "empty", value: nil}, "value"},
            {%Raw{event: nil}, "event"},
            {%StateSnapshot{snapshot: nil}, "snapshot"}
          ] do
        json = EventEncoder.encode_json(event)
        assert %{^field => nil} = decoded = Jason.decode!(json)
        refute Map.has_key?(decoded, "timestamp")
        assert EventEncoder.encode(event) == "data: #{json}\n\n"
      end
    end

    test "treats application metadata named __struct__ as a JSON key" do
      # Native structs stay delegated to their own Jason encoder. Load Date
      # explicitly so this assertion is independent of ExUnit's randomized
      # module/test order on older Elixir and OTP combinations.
      assert Code.ensure_loaded?(Date)

      data = [
        %{"__struct__" => nil},
        %{__struct__: "application-tag", snake_case: nil},
        %{__struct__: :application_tag, mixed_KEY: false},
        %{__struct__: Custom, snake_case: nil},
        ~D[2026-12-10]
      ]

      event = %Custom{name: "app", value: data}

      assert %{
               "value" => [
                 %{"__struct__" => nil},
                 %{"__struct__" => "application-tag", "snake_case" => nil},
                 %{"__struct__" => "application_tag", "mixed_KEY" => false},
                 %{"__struct__" => "Elixir.AgUi.Core.Events.Custom", "snake_case" => nil},
                 "2026-12-10"
               ]
             } =
               event |> EventEncoder.encode_json() |> Jason.decode!()
    end
  end

  describe "content_type/0" do
    test "returns SSE content type" do
      assert EventEncoder.content_type() == "text/event-stream"
    end
  end

  describe "media_type/0" do
    test "returns AG-UI media type" do
      assert EventEncoder.media_type() == "application/vnd.ag-ui.event+proto"
    end
  end

  describe "full event stream encoding" do
    test "encodes a complete agent run lifecycle" do
      events = [
        %RunStarted{thread_id: "t1", run_id: "r1"},
        %TextMessageContent{message_id: "m1", delta: "Hello "},
        %TextMessageContent{message_id: "m1", delta: "world!"},
        %RunFinished{thread_id: "t1", run_id: "r1"}
      ]

      stream = events |> Enum.map(&EventEncoder.encode/1) |> Enum.join()

      # Should have 4 SSE frames
      frames = stream |> String.split("\n\n", trim: true)
      assert length(frames) == 4

      # First frame is RUN_STARTED
      {:ok, first} = frames |> hd() |> String.trim_leading("data: ") |> Jason.decode()
      assert first["type"] == "RUN_STARTED"

      # Last frame is RUN_FINISHED
      {:ok, last} = frames |> List.last() |> String.trim_leading("data: ") |> Jason.decode()
      assert last["type"] == "RUN_FINISHED"
    end
  end
end
