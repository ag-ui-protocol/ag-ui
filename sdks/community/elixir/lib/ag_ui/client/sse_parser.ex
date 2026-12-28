defmodule AgUi.Client.SSEParser do
  @moduledoc false

  alias AgUi.Encoder.EventEncoder

  @default_max_frame_bytes 1_048_576
  defstruct fragments: [],
            data: [],
            skip_lf: false,
            first_line: true,
            frame_bytes: 0,
            max_frame_bytes: @default_max_frame_bytes

  def new(max_frame_bytes) when is_integer(max_frame_bytes) and max_frame_bytes > 0,
    do: %__MODULE__{max_frame_bytes: max_frame_bytes}

  # Frame accounting includes each nonblank field/comment line and one byte for
  # its logical line ending. A blank line ends the frame; LF, CR and CRLF have
  # the same cost, even across chunks. This bounds empty data fields as well as
  # an unfinished line. Production uses 1 MiB between frame delimiters.
  def feed(%__MODULE__{} = parser, chunk) when is_binary(chunk) do
    consume(parser, chunk, [])
  end

  defp consume(parser, "", events), do: {Enum.reverse(events), parser}

  # CR already ended this line; skip only its optional following LF.
  defp consume(%{skip_lf: true} = parser, chunk, events) do
    rest =
      case chunk do
        <<?\n, tail::binary>> -> tail
        _ -> chunk
      end

    consume(%{parser | skip_lf: false}, rest, events)
  end

  defp consume(parser, chunk, events) do
    remaining = parser.max_frame_bytes - parser.frame_bytes
    # Search only as far as the first possible overflow, even for a single huge chunk.
    scope = {0, min(byte_size(chunk), remaining + 1)}

    case :binary.match(chunk, ["\r", "\n"], scope: scope) do
      :nomatch when byte_size(chunk) > remaining ->
        error_result(:sse_frame_too_large, events)

      :nomatch ->
        # A small suffix of a large HTTP chunk must not keep the backing binary alive.
        fragments = [:binary.copy(chunk) | parser.fragments]

        {Enum.reverse(events),
         %{parser | fragments: fragments, frame_bytes: parser.frame_bytes + byte_size(chunk)}}

      {0, 1} when parser.fragments == [] ->
        <<ending, rest::binary>> = chunk
        parser = %{parser | frame_bytes: 0, first_line: false, skip_lf: ending == ?\r}
        {parser, events} = handle_line("", parser, events)
        consume(parser, rest, events)

      {length, 1} when length >= remaining ->
        error_result(:sse_frame_too_large, events)

      {length, 1} ->
        <<part::binary-size(length), ending, rest::binary>> = chunk
        line = IO.iodata_to_binary(Enum.reverse([part | parser.fragments]))
        line = if parser.first_line, do: String.replace_prefix(line, "\uFEFF", ""), else: line
        bytes = if line == "", do: 0, else: parser.frame_bytes + length + 1

        parser = %{
          parser
          | fragments: [],
            first_line: false,
            skip_lf: ending == ?\r,
            frame_bytes: bytes
        }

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
    # Store independent bytes, not a sub-binary of an arbitrarily large HTTP chunk.
    value = :binary.copy(String.replace_prefix(value, " ", ""))
    {%{parser | data: [value | parser.data]}, events}
  end

  defp handle_line("data", parser, events), do: {%{parser | data: ["" | parser.data]}, events}
  defp handle_line(_comment_or_field, parser, events), do: {parser, events}

  defp error_result(reason, []), do: {:error, reason}
  defp error_result(reason, events), do: {:error, reason, Enum.reverse(events)}
end
