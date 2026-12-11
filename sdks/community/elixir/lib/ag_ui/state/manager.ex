defmodule AgUi.State.Manager do
  @moduledoc """
  AG-UI state management with snapshot/delta support.

  Implements the AG-UI state synchronization pattern:
  - `STATE_SNAPSHOT` delivers the full agent state
  - `STATE_DELTA` delivers JSON Patch (RFC 6902) operations

  ## Example

      {:ok, mgr} = AgUi.State.Manager.start_link(name: :my_agent)
      AgUi.State.Manager.set(mgr, %{"count" => 0, "status" => "idle"})
      AgUi.State.Manager.patch(mgr, [%{"op" => "replace", "path" => "/count", "value" => 1}])
      state = AgUi.State.Manager.get(mgr)
      #=> %{"count" => 1, "status" => "idle"}
  """

  use GenServer

  alias AgUi.Core.Events.{StateSnapshot, StateDelta}

  @type patch_op :: %{
          required(String.t()) => String.t(),
          optional(String.t()) => term()
        }

  # -- Public API -------------------------------------------------------------

  @doc "Starts the state manager."
  def start_link(opts \\ []) do
    name = Keyword.get(opts, :name)
    initial = Keyword.get(opts, :initial_state, %{})
    GenServer.start_link(__MODULE__, initial, name: name)
  end

  @doc "Returns the current state."
  @spec get(GenServer.server()) :: map()
  def get(server), do: GenServer.call(server, :get)

  @doc "Replaces the entire state (emits snapshot event)."
  @spec set(GenServer.server(), map()) :: {:ok, %StateSnapshot{}}
  def set(server, state) when is_map(state) do
    GenServer.call(server, {:set, state})
  end

  @doc "Applies JSON Patch operations to the state (emits delta event)."
  @spec patch(GenServer.server(), [patch_op()]) :: {:ok, %StateDelta{}} | {:error, term()}
  def patch(server, operations) when is_list(operations) do
    GenServer.call(server, {:patch, operations})
  end

  @doc "Returns the current state version (number of mutations applied)."
  @spec version(GenServer.server()) :: non_neg_integer()
  def version(server), do: GenServer.call(server, :version)

  @doc "Returns a snapshot event for the current state."
  @spec snapshot(GenServer.server()) :: %StateSnapshot{}
  def snapshot(server), do: GenServer.call(server, :snapshot)

  # -- GenServer Callbacks ----------------------------------------------------

  @impl true
  def init(initial_state) do
    {:ok, %{state: initial_state, version: 0}}
  end

  @impl true
  def handle_call(:get, _from, %{state: state} = data) do
    {:reply, state, data}
  end

  def handle_call({:set, new_state}, _from, %{version: v} = data) do
    event = %StateSnapshot{snapshot: new_state}
    {:reply, {:ok, event}, %{data | state: new_state, version: v + 1}}
  end

  def handle_call({:patch, operations}, _from, %{state: state, version: v} = data) do
    case apply_patch(state, operations) do
      {:ok, new_state} ->
        event = %StateDelta{delta: operations}
        {:reply, {:ok, event}, %{data | state: new_state, version: v + 1}}

      {:error, reason} ->
        {:reply, {:error, reason}, data}
    end
  end

  def handle_call(:version, _from, %{version: v} = data) do
    {:reply, v, data}
  end

  def handle_call(:snapshot, _from, %{state: state} = data) do
    {:reply, %StateSnapshot{snapshot: state}, data}
  end

  # -- JSON Patch (RFC 6902) --------------------------------------------------

  @doc """
  Applies a list of JSON Patch operations to a map.

  Supported operations: add, remove, replace, move, copy, test.
  """
  @spec apply_patch(map(), [patch_op()]) :: {:ok, map()} | {:error, term()}
  def apply_patch(state, operations) do
    Enum.reduce_while(operations, {:ok, state}, fn op, {:ok, current} ->
      case apply_operation(current, op) do
        {:ok, updated} -> {:cont, {:ok, updated}}
        {:error, reason} -> {:halt, {:error, reason}}
      end
    end)
  end

  defp apply_operation(state, %{"path" => path} = op) do
    with {:ok, tokens} <- parse_path(path), do: apply_operation(state, tokens, op)
  end

  defp apply_operation(_state, op), do: {:error, "unsupported operation: #{inspect(op)}"}

  defp apply_operation(state, path, %{"op" => "add", "value" => value}),
    do: change_at_path(state, path, {:add, value})

  defp apply_operation(state, path, %{"op" => "replace", "value" => value}),
    do: change_at_path(state, path, {:replace, value})

  defp apply_operation(state, path, %{"op" => "remove"}),
    do: change_at_path(state, path, :remove)

  defp apply_operation(state, path, %{"op" => "move", "from" => from}) do
    with {:ok, source} <- parse_path(from),
         {:ok, value} <- get_at_path(state, source) do
      cond do
        source == path ->
          {:ok, state}

        List.starts_with?(path, source) ->
          {:error, "cannot move a value into its descendant"}

        true ->
          with {:ok, removed} <- change_at_path(state, source, :remove),
               do: change_at_path(removed, path, {:add, value})
      end
    end
  end

  defp apply_operation(state, path, %{"op" => "copy", "from" => from}) do
    with {:ok, source} <- parse_path(from),
         {:ok, value} <- get_at_path(state, source),
         do: change_at_path(state, path, {:add, value})
  end

  defp apply_operation(state, path, %{"op" => "test", "value" => expected}) do
    case get_at_path(state, path) do
      {:ok, actual} when actual == expected ->
        {:ok, state}

      {:ok, actual} ->
        {:error, "test failed: expected #{inspect(expected)}, got #{inspect(actual)}"}

      {:error, _} = err ->
        err
    end
  end

  defp apply_operation(_state, _path, op), do: {:error, "unsupported operation: #{inspect(op)}"}

  # -- JSON Pointer (RFC 6901) ------------------------------------------------

  defp parse_path(""), do: {:ok, []}

  defp parse_path("/" <> path) do
    if String.valid?(path) and not Regex.match?(~r/~(?![01])/, path) do
      tokens = String.split(path, "/")
      {:ok, Enum.map(tokens, &(&1 |> String.replace("~1", "/") |> String.replace("~0", "~")))}
    else
      {:error, "invalid path: #{inspect(path)}"}
    end
  end

  defp parse_path(path), do: {:error, "invalid path: #{inspect(path)}"}

  defp get_at_path(state, []), do: {:ok, state}

  defp get_at_path(state, [token | rest]) do
    with {:ok, _key, child} <- fetch_child(state, token), do: get_at_path(child, rest)
  end

  defp change_at_path(_state, [], {operation, value}) when operation in [:add, :replace],
    do: {:ok, value}

  defp change_at_path(_state, [], :remove), do: {:error, "cannot remove the document root"}

  defp change_at_path(parent, [token], action), do: change_member(parent, token, action)

  defp change_at_path(parent, [token | rest], action) do
    with {:ok, key, child} <- fetch_child(parent, token),
         {:ok, updated} <- change_at_path(child, rest, action) do
      {:ok, replace_child(parent, key, updated)}
    end
  end

  defp change_member(map, key, {:add, value}) when is_map(map),
    do: {:ok, Map.put(map, key, value)}

  defp change_member(list, "-", {:add, value}) when is_list(list), do: {:ok, list ++ [value]}

  defp change_member(list, token, {:add, value}) when is_list(list) do
    with {:ok, index} <- array_index(token, length(list)),
         do: {:ok, List.insert_at(list, index, value)}
  end

  defp change_member(_parent, _token, {:add, _value}), do: {:error, "cannot set on non-container"}

  defp change_member(parent, token, {:replace, value}) do
    with {:ok, key, _} <- fetch_child(parent, token), do: {:ok, replace_child(parent, key, value)}
  end

  defp change_member(parent, token, :remove) do
    with {:ok, key, _} <- fetch_child(parent, token), do: {:ok, delete_child(parent, key)}
  end

  defp fetch_child(map, key) when is_map(map) do
    case Map.fetch(map, key) do
      {:ok, value} -> {:ok, key, value}
      :error -> {:error, "path not found: #{key}"}
    end
  end

  defp fetch_child(list, token) when is_list(list) do
    with {:ok, index} <- array_index(token, length(list) - 1),
         do: {:ok, index, Enum.at(list, index)}
  end

  defp fetch_child(_parent, _token), do: {:error, "cannot traverse non-container"}

  defp replace_child(map, key, value) when is_map(map), do: Map.put(map, key, value)

  defp replace_child(list, index, value) when is_list(list),
    do: List.replace_at(list, index, value)

  defp delete_child(map, key) when is_map(map), do: Map.delete(map, key)
  defp delete_child(list, index) when is_list(list), do: List.delete_at(list, index)

  defp array_index(token, max) do
    # Bound the size before parsing; round-trip spelling rejects signs and leading zeros.
    with true <- max >= 0 and byte_size(token) <= byte_size(Integer.to_string(max)),
         {index, ""} when index >= 0 and index <= max <- Integer.parse(token),
         ^token <- Integer.to_string(index) do
      {:ok, index}
    else
      _ -> {:error, "invalid array index: #{token}"}
    end
  end
end
