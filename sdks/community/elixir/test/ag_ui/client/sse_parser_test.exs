defmodule AgUi.Client.SSEParserTest do
  use ExUnit.Case, async: true

  alias AgUi.Client.SSEParser

  test "exact per-frame budget is accepted for split LF/CR/CRLF, and one byte less is rejected" do
    line = ~s(data:{"type":"CUSTOM","value":"雪"})
    limit = byte_size(line) + 1
    event = %{"type" => "CUSTOM", "value" => "雪"}

    for ending <- ["\n", "\r", "\r\n"] do
      wire = line <> ending <> ending
      assert {[^event], _} = feed_bytes(SSEParser.new(limit), wire)
      assert {:error, :sse_frame_too_large} = feed_bytes(SSEParser.new(limit - 1), wire)
    end
  end

  test "multiline values, empty data and comments share one frame budget across chunks" do
    lines = [":keep", "data:", "data", ~s(data: {"type":), ~s(data:"RUN_FINISHED"})]
    size = Enum.sum(Enum.map(lines, &(byte_size(&1) + 1)))
    wire = Enum.join(lines, "\r\n") <> "\r\n\r\n"

    assert {[%{"type" => "RUN_FINISHED"}], _} = feed_bytes(SSEParser.new(size), wire)
    assert {:error, :sse_frame_too_large} = feed_bytes(SSEParser.new(size - 1), wire)

    assert {[], pending} = SSEParser.feed(SSEParser.new(10), "data\r\ndata\r\n")
    assert {:error, :sse_frame_too_large} = SSEParser.feed(pending, "d")
  end

  test "limits an unterminated line, including a continuation arriving after an accepted prefix" do
    assert {[], pending} = SSEParser.feed(SSEParser.new(8), "data:123")
    assert {:error, :sse_frame_too_large} = SSEParser.feed(pending, "4")
    assert {:error, :sse_frame_too_large} = SSEParser.feed(pending, "\n")

    assert {:error, :sse_frame_too_large} =
             SSEParser.feed(%SSEParser{}, :binary.copy("x", 1_048_577))
  end

  test "independent frames reset the budget even when received together or split after CR" do
    line = "data:{}"
    parser = SSEParser.new(byte_size(line) + 1)
    many = :binary.copy(line <> "\r\n\r\n", 30)
    assert {events, next} = SSEParser.feed(parser, many <> line <> "\r")
    assert events == List.duplicate(%{}, 30)
    assert {[%{}], _} = SSEParser.feed(next, "\n\r")
  end

  test "returns completed events before a later frame exceeds the budget" do
    limit = byte_size(~s(data:{"type":"CUSTOM"})) + 1
    parser = SSEParser.new(limit)
    valid = ~s(data:{"type":"CUSTOM"}) <> "\n\n"
    oversized = "data:" <> :binary.copy("x", limit)

    assert {:error, :sse_frame_too_large, [%{"type" => "CUSTOM"}]} =
             SSEParser.feed(parser, valid <> oversized)
  end

  test "keeps completed events when a later malformed JSON frame is skipped" do
    parser = SSEParser.new(64)

    wire =
      ~s(data:{"type":"CUSTOM","value":1}) <>
        "\n\n" <>
        "data:{malformed}\n\n" <>
        ~s(data:{"type":"RUN_FINISHED"}) <> "\n\n"

    assert {[%{"type" => "CUSTOM", "value" => 1}, %{"type" => "RUN_FINISHED"}], _} =
             SSEParser.feed(parser, wire)
  end

  test "small retained fields and fragments do not pin the input chunk containing earlier frames" do
    prefix = :binary.copy(":comment\n\n", 2048)
    value = :binary.copy("x", 128)
    parser = SSEParser.new(1024)

    assert {[], %{fragments: [fragment]}} = SSEParser.feed(parser, prefix <> "data:" <> value)
    assert :binary.referenced_byte_size(fragment) == byte_size(fragment)

    assert {[], %{data: [^value]}} =
             {[], pending} = SSEParser.feed(parser, prefix <> "data:" <> value <> "\n")

    assert :binary.referenced_byte_size(hd(pending.data)) == byte_size(value)
  end

  defp feed_bytes(parser, wire) do
    Enum.reduce_while(:binary.bin_to_list(wire), {[], parser}, fn byte, {events, state} ->
      case SSEParser.feed(state, <<byte>>) do
        {:error, _} = error -> {:halt, error}
        {new_events, next} -> {:cont, {events ++ new_events, next}}
      end
    end)
  end
end
