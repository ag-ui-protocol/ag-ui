defmodule AgUi.Encoder.EventEncoder do
  @moduledoc """
  Encodes AG-UI events to SSE (Server-Sent Events) format.

  Events are serialized to JSON with camelCase keys and wrapped in the
  SSE `data:` frame format. Optional nil fields are omitted; required
  nullable fields and nulls inside application data are preserved.

  ## Example

      iex> event = %AgUi.Core.Events.RunStarted{thread_id: "t1", run_id: "r1"}
      iex> AgUi.Encoder.EventEncoder.encode(event)
      "data: {\\"type\\":\\"RUN_STARTED\\",\\"threadId\\":\\"t1\\",\\"runId\\":\\"r1\\"}\\n\\n"
  """

  @agui_media_type "application/vnd.ag-ui.event+proto"

  @doc "Returns the AG-UI binary media type."
  @spec media_type() :: String.t()
  def media_type, do: @agui_media_type

  @doc "Returns the SSE content type."
  @spec content_type() :: String.t()
  def content_type, do: "text/event-stream"

  @doc """
  Encodes an event struct to an SSE data frame.

  Converts struct keys to camelCase, omits unset optional fields, and wraps
  in `data: <json>\\n\\n` format.
  """
  @spec encode(struct()) :: String.t()
  def encode(%{__struct__: _} = event) do
    "data: #{encode_json(event)}\n\n"
  end

  @doc """
  Encodes an event or run-input struct to JSON without SSE framing.

  Nested protocol structs use camelCase fields. Application-defined map keys
  and explicit null values are retained.
  """
  @spec encode_json(struct()) :: String.t()
  def encode_json(%{__struct__: _} = event) do
    event
    |> protocol_object()
    |> Jason.encode!()
  end

  @doc """
  Decodes a JSON string into an event map with snake_case keys.
  """
  @spec decode_json(String.t()) :: {:ok, map()} | {:error, term()}
  def decode_json(json) do
    case Jason.decode(json) do
      {:ok, map} when is_map(map) ->
        snake =
          map
          |> Enum.map(fn {k, v} -> {to_snake_case(k), v} end)
          |> Map.new()

        {:ok, snake}

      {:ok, _} ->
        {:error, :expected_json_object}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # -- Private helpers --------------------------------------------------------

  # Only struct field names are protocol keys. Plain maps are application data.
  defp protocol_object(%{__struct__: module} = value) do
    value
    |> Map.from_struct()
    |> Enum.reject(fn {key, field} -> is_nil(field) and not nullable?(module, key) end)
    |> Map.new(fn {key, field} -> {to_camel_case(key), wire_value(field)} end)
  end

  defp nullable?(AgUi.Core.Events.Custom, :value), do: true
  defp nullable?(AgUi.Core.Events.Raw, :event), do: true
  defp nullable?(AgUi.Core.Events.StateSnapshot, :snapshot), do: true
  defp nullable?(_, _), do: false

  defp wire_value(%{__struct__: module} = value) when is_atom(module) do
    # A map may use :__struct__ as application metadata. Only treat it as a
    # struct when its fields match the module's actual struct definition.
    protocol_module? =
      case Atom.to_string(module) do
        "Elixir.AgUi.Core.Types." <> _ -> true
        "Elixir.AgUi.Core.Events." <> _ -> true
        _ -> false
      end

    fields =
      cond do
        protocol_module? and Code.ensure_loaded?(module) and
            function_exported?(module, :__info__, 1) ->
          module.__info__(:struct)

        function_exported?(module, :__info__, 1) ->
          module.__info__(:struct)

        true ->
          nil
      end

    if is_list(fields) and map_size(value) == length(fields) + 1 and
         Enum.all?(fields, &Map.has_key?(value, &1.field)) do
      if protocol_module?, do: protocol_object(value), else: value
    else
      payload_map(value)
    end
  end

  defp wire_value(value) when is_map(value), do: payload_map(value)
  defp wire_value(value) when is_list(value), do: Enum.map(value, &wire_value/1)
  defp wire_value(value), do: value

  defp payload_map(value) do
    value
    |> Map.to_list()
    |> Map.new(fn
      {:__struct__, field} -> {"__struct__", wire_value(field)}
      {key, field} -> {key, wire_value(field)}
    end)
  end

  defp to_camel_case(atom) when is_atom(atom) do
    atom
    |> Atom.to_string()
    |> to_camel_case()
  end

  defp to_camel_case(string) when is_binary(string) do
    [first | rest] = String.split(string, "_")
    first <> Enum.map_join(rest, "", &String.capitalize/1)
  end

  defp to_snake_case(string) when is_binary(string) do
    string
    |> String.replace(~r/([A-Z])/, "_\\1")
    |> String.downcase()
    |> String.trim_leading("_")
  end
end
