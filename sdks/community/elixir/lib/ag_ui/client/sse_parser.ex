defmodule AgUi.Client.SSEParser do
  @moduledoc false

  alias AgUi.Encoder.EventEncoder

  defstruct fragments: [], data: [], skip_lf: false, first_line: true

  # A CR ends the line immediately. The next byte, even in the next chunk,
  # is ignored only if it is the LF half of that same line ending.
  def feed(%__MODULE__{} = parser, chunk) when is_binary(chunk) do
    consume(parser, chunk, [])
  end

  defp consume(parser, "", events), do: {Enum.reverse(events), parser}

  defp consume(%{skip_lf: true} = parser, chunk, events) do
    rest =
      case chunk do
        <<?\n, tail::binary>> -> tail
        _ -> chunk
      end

    consume(%{parser | skip_lf: false}, rest, events)
  end

  defp consume(parser, chunk, events) do
    case :binary.match(chunk, ["\r", "\n"]) do
      :nomatch ->
        {Enum.reverse(events), %{parser | fragments: [chunk | parser.fragments]}}

      {length, 1} ->
        <<part::binary-size(length), ending, rest::binary>> = chunk
        line = IO.iodata_to_binary(Enum.reverse([part | parser.fragments]))
        line = if parser.first_line, do: String.replace_prefix(line, "\uFEFF", ""), else: line
        parser = %{parser | fragments: [], first_line: false, skip_lf: ending == ?\r}
        {parser, events} = handle_line(line, parser, events)
        consume(parser, rest, events)
    end
  end

  defp handle_line("", %{data: []} = parser, events), do: {parser, events}

  defp handle_line("", parser, events) do
    json = parser.data |> Enum.reverse() |> Enum.join("\n")

    case EventEncoder.decode_json(json) do
      {:ok, event} -> {%{parser | data: []}, [event | events]}
      {:error, _} -> {%{parser | data: []}, events}
    end
  end

  defp handle_line("data:" <> value, parser, events) do
    {%{parser | data: [String.replace_prefix(value, " ", "") | parser.data]}, events}
  end

  defp handle_line("data", parser, events), do: {%{parser | data: ["" | parser.data]}, events}
  defp handle_line(_comment_or_field, parser, events), do: {parser, events}
end
