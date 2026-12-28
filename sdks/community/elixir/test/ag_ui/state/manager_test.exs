defmodule AgUi.State.ManagerTest do
  use ExUnit.Case, async: true

  alias AgUi.State.Manager
  alias AgUi.Core.Events.{StateSnapshot, StateDelta}

  setup do
    {:ok, pid} = Manager.start_link(initial_state: %{"count" => 0, "name" => "test"})
    %{mgr: pid}
  end

  describe "get/1" do
    test "returns initial state", %{mgr: mgr} do
      assert Manager.get(mgr) == %{"count" => 0, "name" => "test"}
    end
  end

  describe "set/2" do
    test "replaces state and returns snapshot event", %{mgr: mgr} do
      new_state = %{"count" => 5, "status" => "active"}
      {:ok, %StateSnapshot{snapshot: ^new_state}} = Manager.set(mgr, new_state)
      assert Manager.get(mgr) == new_state
    end
  end

  describe "patch/2" do
    test "applies replace operation", %{mgr: mgr} do
      ops = [%{"op" => "replace", "path" => "/count", "value" => 42}]
      {:ok, %StateDelta{delta: ^ops}} = Manager.patch(mgr, ops)
      assert Manager.get(mgr)["count"] == 42
    end

    test "applies add operation", %{mgr: mgr} do
      ops = [%{"op" => "add", "path" => "/status", "value" => "running"}]
      {:ok, _event} = Manager.patch(mgr, ops)
      assert Manager.get(mgr)["status"] == "running"
    end

    test "applies remove operation", %{mgr: mgr} do
      ops = [%{"op" => "remove", "path" => "/name"}]
      {:ok, _event} = Manager.patch(mgr, ops)
      refute Map.has_key?(Manager.get(mgr), "name")
    end

    test "applies multiple operations atomically", %{mgr: mgr} do
      ops = [
        %{"op" => "replace", "path" => "/count", "value" => 10},
        %{"op" => "add", "path" => "/active", "value" => true}
      ]

      {:ok, _event} = Manager.patch(mgr, ops)
      state = Manager.get(mgr)
      assert state["count"] == 10
      assert state["active"] == true
    end

    test "returns error for invalid path", %{mgr: mgr} do
      ops = [%{"op" => "replace", "path" => "/nonexistent/deep", "value" => 1}]
      {:error, _reason} = Manager.patch(mgr, ops)
      # State unchanged
      assert Manager.get(mgr)["count"] == 0
    end

    test "test operation validates value", %{mgr: mgr} do
      ops = [%{"op" => "test", "path" => "/count", "value" => 0}]
      {:ok, _event} = Manager.patch(mgr, ops)

      bad_ops = [%{"op" => "test", "path" => "/count", "value" => 999}]
      {:error, _reason} = Manager.patch(mgr, bad_ops)
    end

    test "move operation", %{mgr: mgr} do
      ops = [%{"op" => "move", "from" => "/name", "path" => "/label"}]
      {:ok, _event} = Manager.patch(mgr, ops)
      state = Manager.get(mgr)
      refute Map.has_key?(state, "name")
      assert state["label"] == "test"
    end

    test "copy operation", %{mgr: mgr} do
      ops = [%{"op" => "copy", "from" => "/name", "path" => "/alias"}]
      {:ok, _event} = Manager.patch(mgr, ops)
      state = Manager.get(mgr)
      assert state["name"] == "test"
      assert state["alias"] == "test"
    end
  end

  describe "version/1" do
    test "starts at 0", %{mgr: mgr} do
      assert Manager.version(mgr) == 0
    end

    test "increments on set", %{mgr: mgr} do
      Manager.set(mgr, %{"a" => 1})
      assert Manager.version(mgr) == 1
    end

    test "increments on successful patch", %{mgr: mgr} do
      Manager.patch(mgr, [%{"op" => "replace", "path" => "/count", "value" => 1}])
      assert Manager.version(mgr) == 1
    end

    test "does not increment on failed patch", %{mgr: mgr} do
      Manager.patch(mgr, [%{"op" => "replace", "path" => "/bad/path", "value" => 1}])
      assert Manager.version(mgr) == 0
    end
  end

  describe "snapshot/1" do
    test "returns current state as snapshot event", %{mgr: mgr} do
      %StateSnapshot{snapshot: snap} = Manager.snapshot(mgr)
      assert snap == %{"count" => 0, "name" => "test"}
    end
  end

  describe "apply_patch/2 (static)" do
    test "nested path operations" do
      state = %{"a" => %{"b" => %{"c" => 1}}}
      ops = [%{"op" => "replace", "path" => "/a/b/c", "value" => 2}]
      {:ok, result} = Manager.apply_patch(state, ops)
      assert result["a"]["b"]["c"] == 2
    end

    test "escaped path characters" do
      state = %{"a/b" => 1, "c~d" => 2}
      ops = [%{"op" => "replace", "path" => "/a~1b", "value" => 10}]
      {:ok, result} = Manager.apply_patch(state, ops)
      assert result["a/b"] == 10
    end

    test "array operations" do
      state = %{"items" => ["a", "b", "c"]}
      ops = [%{"op" => "replace", "path" => "/items/1", "value" => "B"}]
      {:ok, result} = Manager.apply_patch(state, ops)
      assert result["items"] == ["a", "B", "c"]
    end

    test "array append with dash" do
      state = %{"items" => ["a", "b"]}
      ops = [%{"op" => "add", "path" => "/items/-", "value" => "c"}]
      {:ok, result} = Manager.apply_patch(state, ops)
      assert result["items"] == ["a", "b", "c"]
    end

    test "array add inserts before an element or at the current end" do
      state = %{"items" => ["a", "b"]}

      ops = [
        %{"op" => "add", "path" => "/items/0", "value" => "first"},
        %{"op" => "add", "path" => "/items/2", "value" => "middle"},
        %{"op" => "add", "path" => "/items/4", "value" => "last"}
      ]

      assert {:ok, %{"items" => ["first", "a", "middle", "b", "last"]}} =
               Manager.apply_patch(state, ops)
    end

    test "removing and adding below an array element rebuilds the existing child in place" do
      state = %{"items" => [%{"tags" => ["a", "b"], "keep" => nil}, %{"last" => true}]}

      ops = [
        %{"op" => "remove", "path" => "/items/0/tags/0"},
        %{"op" => "remove", "path" => "/items/0/keep"},
        %{"op" => "add", "path" => "/items/0/tags/0", "value" => "new"}
      ]

      assert {:ok, %{"items" => [%{"tags" => ["new", "b"]}, %{"last" => true}]}} =
               Manager.apply_patch(state, ops)
    end

    test "copy inserts and move resolves its destination after removing the source" do
      state = %{"items" => ["a", "b", "c", "d"], "meta" => [%{"key" => nil}]}

      ops = [
        %{"op" => "move", "from" => "/items/0", "path" => "/items/2"},
        %{"op" => "copy", "from" => "/items/0", "path" => "/items/1"},
        %{"op" => "move", "from" => "/meta/0/key", "path" => "/items/-"}
      ]

      assert {:ok, %{"items" => ["b", "b", "c", "a", "d", nil], "meta" => [%{}]}} =
               Manager.apply_patch(state, ops)
    end

    test "rejects invalid array spellings and out-of-bounds access for every operation" do
      state = %{"items" => ["a", "b"]}

      for token <- ["", "00", "01", "+1", "-0", "-1", "1x", "3", " 1", "1\n", "١"] do
        path = "/items/" <> token

        for op <- [
              %{"op" => "add", "path" => path, "value" => 0},
              %{"op" => "replace", "path" => path, "value" => 0},
              %{"op" => "remove", "path" => path},
              %{"op" => "test", "path" => path, "value" => "a"},
              %{"op" => "copy", "from" => path, "path" => "/copy"},
              %{"op" => "move", "from" => "/items/0", "path" => path}
            ] do
          assert {:error, _} = Manager.apply_patch(state, [op])
        end
      end

      for path <- ["/items/2", "/items/-"] do
        assert {:error, _} = Manager.apply_patch(state, [%{"op" => "remove", "path" => path}])
      end
    end

    test "only the final add member may be absent or append to an array" do
      state = %{"items" => [%{}], "null" => nil, "scalar" => 1}

      for path <- ["/missing/deep", "/null/deep", "/scalar/deep", "/items/-/new", "/items/1/new"] do
        assert {:error, _} =
                 Manager.apply_patch(state, [%{"op" => "add", "path" => path, "value" => nil}])
      end
    end

    test "root, empty keys, escape order and map keys that resemble array tokens stay distinct" do
      state = %{"" => %{"a/b" => 2}, "~1" => false, "01" => 3, "-" => 4}

      ops = [
        %{"op" => "test", "path" => "//a~1b", "value" => 2},
        %{"op" => "test", "path" => "/~01", "value" => false},
        %{"op" => "test", "path" => "/01", "value" => 3},
        %{"op" => "test", "path" => "/-", "value" => 4},
        %{"op" => "move", "from" => "", "path" => ""},
        %{"op" => "copy", "from" => "", "path" => "/copy"},
        %{"op" => "move", "from" => "/copy", "path" => ""},
        %{"op" => "test", "path" => "", "value" => state},
        %{"op" => "replace", "path" => "", "value" => []},
        %{"op" => "add", "path" => "", "value" => nil}
      ]

      assert {:ok, nil} = Manager.apply_patch(state, ops)
      assert {:error, _} = Manager.apply_patch(state, [%{"op" => "remove", "path" => ""}])
    end

    test "rejects invalid pointers and source/destination escapes without changing state", %{
      mgr: mgr
    } do
      initial = Manager.get(mgr)

      for pointer <- [nil, 1, %{}, ["count"], "count", "/~", "/~2", "/foo~01~x"] do
        for op <- [
              %{"op" => "add", "path" => pointer, "value" => 3},
              %{"op" => "copy", "from" => pointer, "path" => "/copy"},
              %{"op" => "move", "from" => "/name", "path" => pointer}
            ] do
          prior = %{"op" => "replace", "path" => "/count", "value" => 99}
          assert {:error, _} = Manager.patch(mgr, [prior, op])
        end
      end

      assert Manager.get(mgr) == initial
      assert Manager.version(mgr) == 0
    end

    test "move rejects strict descendants before array reindexing and allows lookalike siblings" do
      state = %{"items" => [%{"id" => 1}, %{"id" => 2}], "a/b" => 3, "a/bc" => %{}}

      for {source, dest} <- [
            {"/items/0", "/items/0/child"},
            {"/a~1b", "/a~1b/child"},
            {"", "/new"}
          ] do
        assert {:error, _} =
                 Manager.apply_patch(state, [%{"op" => "move", "from" => source, "path" => dest}])
      end

      assert {:ok, %{"a/bc" => %{"child" => 3}} = result} =
               Manager.apply_patch(state, [
                 %{"op" => "move", "from" => "/a~1b", "path" => "/a~1bc/child"}
               ])

      refute Map.has_key?(result, "a/b")
      same = %{"op" => "move", "from" => "/missing", "path" => "/missing"}
      assert {:error, _} = Manager.apply_patch(state, [same])
    end

    test "test uses JSON equality recursively without coercing strings or reordering arrays" do
      state = %{"data" => [1, %{"n" => 2.0, "flag" => true}]}
      op = %{"op" => "test", "path" => "/data", "value" => [1.0, %{"flag" => true, "n" => 2}]}
      assert {:ok, ^state} = Manager.apply_patch(state, [op])

      for value <- [
            ["1", %{"n" => 2, "flag" => true}],
            [%{"n" => 2, "flag" => true}, 1],
            [1, %{"n" => 2}]
          ] do
        assert {:error, _} = Manager.apply_patch(state, [%{op | "value" => value}])
      end
    end
  end
end
