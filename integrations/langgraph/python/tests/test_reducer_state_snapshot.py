"""Streamed STATE_SNAPSHOT must honor LangGraph channel reducers (#2628).

``dict.update`` on ``on_chain_end`` output keeps only the last write to an
``Annotated[list, operator.add]`` channel. Merge through the compiled graph's
channel operators. Do not refresh from ``aget_state``: the checkpoint can
still hold the previous value when ``on_chain_end`` fires, which would undo
the node's write.
"""

import asyncio
import operator
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from ag_ui.core import EventType, RunAgentInput

from tests._helpers import make_agent


def _chain_end(node: str, output: dict, *, name=None, tags=None):
    return {
        "event": "on_chain_end",
        "name": node if name is None else name,
        "data": {"output": output},
        "metadata": {"langgraph_node": node, "langgraph_checkpoint_ns": f"{node}:abc"},
        "tags": ["graph:step:1"] if tags is None else tags,
        "run_id": "run-1",
    }


def _chain_start(node: str):
    return {
        "event": "on_chain_start",
        "name": node,
        "data": {},
        "metadata": {"langgraph_node": node, "langgraph_checkpoint_ns": f"{node}:abc"},
        "run_id": "run-1",
    }


def _ids(snap):
    results = snap.get("plan_results") if isinstance(snap, dict) else None
    if not results:
        return None
    return [item.get("id") for item in results]


class TestReducerAwareStateSnapshot(unittest.IsolatedAsyncioTestCase):
    async def test_fan_out_list_channel_keeps_all_writes(self):
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {
            "plan_results": MagicMock(operator=operator.add),
        }

        stream_events = [
            _chain_start("worker_a"),
            _chain_end("worker_a", {"plan_results": [{"id": 1}]}),
            _chain_start("worker_b"),
            _chain_end("worker_b", {"plan_results": [{"id": 2}]}),
        ]

        async def fake_stream():
            for ev in stream_events:
                yield ev

        async def fake_prepare(*_args, **_kwargs):
            return {
                "stream": fake_stream(),
                "state": {"plan_results": []},
                "config": {"configurable": {"thread_id": "thread-1"}},
            }

        def fake_get_state_snapshot(state):
            if isinstance(state, dict):
                return state
            return getattr(state, "values", {}) or {}

        async def final_aget_state(_config=None):
            # After the stream, the checkpoint is complete. Mid-stream
            # on_chain_end must not read this, or worker A would jump to
            # [1, 2] and skip the [1] snapshot.
            snap = MagicMock()
            snap.values = {"plan_results": [{"id": 1}, {"id": 2}]}
            snap.tasks = []
            snap.next = []
            snap.metadata = {"writes": {}}
            return snap

        with patch.object(agent, "prepare_stream", AsyncMock(side_effect=fake_prepare)), \
             patch.object(agent.graph, "aget_state", side_effect=final_aget_state), \
             patch.object(agent, "get_state_snapshot", side_effect=fake_get_state_snapshot):
            input_data = RunAgentInput(
                thread_id="thread-1",
                run_id="run-1",
                messages=[],
                state={},
                tools=[],
                context=[],
                forwarded_props={},
            )
            snapshots = []
            async for ev in agent._handle_stream_events(input_data):
                if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT:
                    snapshots.append(
                        ev.model_copy(deep=True).snapshot
                        if hasattr(ev, "model_copy")
                        else dict(ev.snapshot)
                    )

        self.assertEqual(
            [snap.get("plan_results") for snap in snapshots],
            [
                [{"id": 1}],
                [{"id": 1}, {"id": 2}],
                [{"id": 1}, {"id": 2}],
            ],
        )

    async def test_nested_chain_end_does_not_double_count_reducer_write(self):
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {
            "plan_results": MagicMock(operator=operator.add),
        }

        stream_events = [
            _chain_start("worker_a"),
            _chain_end(
                "worker_a",
                {"plan_results": [{"id": 1}]},
                name="RunnableLambda",
                tags=["seq:step:1"],
            ),
            _chain_end("worker_a", {"plan_results": [{"id": 1}]}),
        ]

        async def fake_stream():
            for ev in stream_events:
                yield ev

        async def fake_prepare(*_args, **_kwargs):
            return {
                "stream": fake_stream(),
                "state": {"plan_results": []},
                "config": {"configurable": {"thread_id": "thread-1"}},
            }

        def fake_get_state_snapshot(state):
            if isinstance(state, dict):
                return state
            return getattr(state, "values", {}) or {}

        async def final_aget_state(_config=None):
            snap = MagicMock()
            snap.values = {"plan_results": [{"id": 1}]}
            snap.tasks = []
            snap.next = []
            snap.metadata = {"writes": {}}
            return snap

        with patch.object(agent, "prepare_stream", AsyncMock(side_effect=fake_prepare)), \
             patch.object(agent.graph, "aget_state", side_effect=final_aget_state), \
             patch.object(agent, "get_state_snapshot", side_effect=fake_get_state_snapshot):
            input_data = RunAgentInput(
                thread_id="thread-1",
                run_id="run-1",
                messages=[],
                state={},
                tools=[],
                context=[],
                forwarded_props={},
            )
            snapshots = []
            async for ev in agent._handle_stream_events(input_data):
                if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT:
                    snapshots.append(
                        ev.model_copy(deep=True).snapshot
                        if hasattr(ev, "model_copy")
                        else dict(ev.snapshot)
                    )

        self.assertEqual(
            [snap.get("plan_results") for snap in snapshots],
            [
                [{"id": 1}],
                [{"id": 1}],
            ],
        )


class TestRealGraphReducerSnapshots(unittest.IsolatedAsyncioTestCase):
    async def test_send_fanout_snapshots_accumulate(self):
        try:
            from typing import Annotated, TypedDict

            from ag_ui.core import UserMessage
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.graph import END, START, StateGraph
            from langgraph.types import Send

            from ag_ui_langgraph.agent import LangGraphAgent
        except ImportError as exc:
            self.skipTest(f"langgraph fan-out helpers unavailable: {exc}")

        class State(TypedDict):
            items: list
            plan_results: Annotated[list, operator.add]

        def continue_workers(state: State):
            return [Send("worker", {"items": [item]}) for item in state["items"]]

        def worker(state: State):
            return {"plan_results": [{"id": state["items"][0]}]}

        builder = StateGraph(State)
        builder.add_node("worker", worker)
        builder.add_conditional_edges(START, continue_workers, ["worker"])
        builder.add_edge("worker", END)
        graph = builder.compile(checkpointer=InMemorySaver())

        agent = LangGraphAgent(name="fanout", graph=graph, emit_raw_events=False)
        input_data = RunAgentInput(
            thread_id="thread-fanout",
            run_id="run-fanout",
            messages=[UserMessage(id="m1", role="user", content="go")],
            state={"items": [1, 2]},
            tools=[],
            context=[],
            forwarded_props={},
        )
        emitted = [ev async for ev in agent.run(input_data)]
        snapshots = [
            ev.snapshot
            for ev in emitted
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT
        ]
        # Exclude the already-correct final checkpoint snapshot.
        id_seqs = [seq for seq in (_ids(snap) for snap in snapshots[:-1]) if seq]
        self.assertTrue(
            any(sorted(seq) == [1, 2] for seq in id_seqs),
            f"merged fan-out must appear in worker snapshots, got {id_seqs!r}",
        )
        self.assertTrue(
            any(seq in ([1], [2]) for seq in id_seqs),
            f"a single-worker snapshot must appear before the merge, got {id_seqs!r}",
        )

    async def test_stream_local_reducer_failure_recovers_from_real_checkpoint(self):
        from typing import Annotated, TypedDict

        from langgraph.checkpoint.memory import InMemorySaver
        from langgraph.graph import END, START, StateGraph

        from ag_ui_langgraph.agent import LangGraphAgent

        def merge(old, new):
            if not old and new == [{"id": 2}]:
                raise ValueError("missing initial result")
            return old + new

        class State(TypedDict):
            plan_results: Annotated[list, merge]
            status: str

        builder = StateGraph(State)
        builder.add_node("worker", lambda _: {"plan_results": [{"id": 2}]})
        builder.add_node("done", lambda _: {"status": "done"})
        builder.add_edge(START, "worker")
        builder.add_edge("worker", "done")
        builder.add_edge("done", END)
        graph = builder.compile(checkpointer=InMemorySaver())
        agent = LangGraphAgent(name="recovery", graph=graph, emit_raw_events=False)
        # Forwarded graph inputs seed the real reducer, while the stream-local
        # accumulator starts from the state supplied by the client.
        input_data = RunAgentInput(
            thread_id="thread-recovery",
            run_id="run-recovery",
            messages=[],
            state={"status": "running"},
            tools=[],
            context=[],
            forwarded_props={"plan_results": [{"id": 1}]},
        )
        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as logs:
            events = [event async for event in agent.run(input_data)]

        self.assertIn("missing initial result", "\n".join(logs.output))
        self.assertEqual(events[-1].type, EventType.RUN_FINISHED)
        snapshots = [event.snapshot for event in events if event.type == EventType.STATE_SNAPSHOT]
        self.assertEqual([(_ids(snap), snap["status"]) for snap in snapshots], [([1, 2], "done")])

    async def test_nested_runnable_does_not_duplicate_reducer_write(self):
        try:
            from typing import Annotated, TypedDict

            from ag_ui.core import UserMessage
            from langchain_core.runnables import RunnableLambda
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.graph import END, START, StateGraph

            from ag_ui_langgraph.agent import LangGraphAgent
        except ImportError as exc:
            self.skipTest(f"langgraph nested helpers unavailable: {exc}")

        class State(TypedDict):
            plan_results: Annotated[list, operator.add]

        async def worker(state: State):
            leaf = RunnableLambda(lambda _s: {"plan_results": [{"id": 1}]})
            return await leaf.ainvoke(state)

        builder = StateGraph(State)
        builder.add_node("worker", worker)
        builder.add_edge(START, "worker")
        builder.add_edge("worker", END)
        graph = builder.compile(checkpointer=InMemorySaver())

        agent = LangGraphAgent(name="nested", graph=graph, emit_raw_events=False)
        input_data = RunAgentInput(
            thread_id="thread-nested",
            run_id="run-nested",
            messages=[UserMessage(id="m1", role="user", content="go")],
            state={"plan_results": []},
            tools=[],
            context=[],
            forwarded_props={},
        )
        emitted = [ev async for ev in agent.run(input_data)]
        snapshots = [
            ev.snapshot
            for ev in emitted
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT
        ]
        id_seqs = [seq for seq in (_ids(snap) for snap in snapshots) if seq]
        self.assertTrue(id_seqs, f"expected reducer snapshots, got {snapshots!r}")
        self.assertNotIn(
            [1, 1],
            id_seqs,
            f"nested on_chain_end must not double-count the node write, got {id_seqs!r}",
        )
        self.assertEqual(id_seqs[-1], [1])

    async def test_scalar_state_streams_before_completion(self):
        try:
            from typing import TypedDict

            from ag_ui.core import UserMessage
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.graph import END, START, StateGraph

            from ag_ui_langgraph.agent import LangGraphAgent
        except ImportError as exc:
            self.skipTest(f"langgraph scalar helpers unavailable: {exc}")

        class State(TypedDict):
            status: str

        def set_new(_state: State):
            return {"status": "new"}

        builder = StateGraph(State)
        builder.add_node("set_new", set_new)
        builder.add_edge(START, "set_new")
        builder.add_edge("set_new", END)
        graph = builder.compile(checkpointer=InMemorySaver())

        agent = LangGraphAgent(name="scalar", graph=graph, emit_raw_events=False)
        input_data = RunAgentInput(
            thread_id="thread-scalar",
            run_id="run-scalar",
            messages=[UserMessage(id="m1", role="user", content="go")],
            state={"status": "old"},
            tools=[],
            context=[],
            forwarded_props={},
        )
        emitted = [ev async for ev in agent.run(input_data)]
        snapshots = [
            ev.snapshot
            for ev in emitted
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT
        ]
        # Exclude the final checkpoint snapshot, which is correct either way.
        statuses = [
            snap.get("status")
            for snap in snapshots[:-1]
            if isinstance(snap, dict) and snap.get("status")
        ]
        self.assertIn(
            "new",
            statuses,
            f"status=new must stream at node exit, not only at the final checkpoint, got {statuses!r}",
        )

    async def test_delayed_checkpoint_write_still_streams_node_output(self):
        try:
            from typing import TypedDict

            from ag_ui.core import UserMessage
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.graph import END, START, StateGraph

            from ag_ui_langgraph.agent import LangGraphAgent
        except ImportError as exc:
            self.skipTest(f"langgraph delayed-checkpoint helpers unavailable: {exc}")

        class State(TypedDict):
            status: str

        def set_new(_state: State):
            return {"status": "new"}

        class LaggingSaver(InMemorySaver):
            """Keep old state readable while withholding newer checkpoint writes."""

            def put(self, config, checkpoint, metadata, new_versions):
                if checkpoint["channel_values"].get("status") != "new":
                    return super().put(config, checkpoint, metadata, new_versions)
                return {
                    "configurable": {
                        **config["configurable"],
                        "checkpoint_id": checkpoint["id"],
                    }
                }

            def put_writes(self, config, writes, task_id, task_path=""):
                # aget_state can also reconstruct new state from pending writes.
                if any(key == "status" and value == "new" for key, value in writes):
                    return
                return super().put_writes(config, writes, task_id, task_path)

        builder = StateGraph(State)
        builder.add_node("set_new", set_new)
        builder.add_edge(START, "set_new")
        builder.add_edge("set_new", END)
        graph = builder.compile(checkpointer=LaggingSaver())

        agent = LangGraphAgent(name="lag", graph=graph, emit_raw_events=False)
        input_data = RunAgentInput(
            thread_id="thread-lag",
            run_id="run-lag",
            messages=[UserMessage(id="m1", role="user", content="go")],
            state={"status": "old"},
            tools=[],
            context=[],
            forwarded_props={},
        )
        emitted = [ev async for ev in agent.run(input_data)]
        snapshots = [
            ev.snapshot
            for ev in emitted
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT
        ]
        # Exclude the final snapshot so only the node-exit stream counts.
        statuses = [
            snap.get("status")
            for snap in snapshots[:-1]
            if isinstance(snap, dict) and "status" in snap
        ]
        self.assertIn(
            "new",
            statuses,
            f"node output must stream even when the checkpoint lags, got {statuses!r} from {snapshots!r}",
        )

    async def test_compiled_subgraph_chain_end_counts_parent_once(self):
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {
            "plan_results": MagicMock(operator=operator.add),
        }

        inner = {
            "event": "on_chain_end",
            "name": "child_worker",
            "data": {"output": {"plan_results": [{"id": 1}]}},
            "metadata": {
                "langgraph_node": "child_worker",
                "langgraph_checkpoint_ns": "child:abc",
            },
            "tags": ["graph:step:1"],
            "run_id": "run-1",
        }
        parent = {
            "event": "on_chain_end",
            "name": "child",
            "data": {"output": {"plan_results": [{"id": 1}]}},
            "metadata": {
                "langgraph_node": "child",
                "langgraph_checkpoint_ns": "",
            },
            "tags": ["graph:step:2"],
            "run_id": "run-1",
        }

        stream_events = [
            _chain_start("child_worker"),
            inner,
            _chain_start("child"),
            parent,
        ]

        async def fake_stream():
            for ev in stream_events:
                yield ev

        async def fake_prepare(*_args, **_kwargs):
            return {
                "stream": fake_stream(),
                "state": {"plan_results": []},
                "config": {"configurable": {"thread_id": "thread-1"}},
            }

        def fake_get_state_snapshot(state):
            if isinstance(state, dict):
                return state
            return getattr(state, "values", {}) or {}

        async def final_aget_state(_config=None):
            snap = MagicMock()
            snap.values = {"plan_results": [{"id": 1}]}
            snap.tasks = []
            snap.next = []
            snap.metadata = {"writes": {}}
            return snap

        with patch.object(agent, "prepare_stream", AsyncMock(side_effect=fake_prepare)), \
             patch.object(agent.graph, "aget_state", side_effect=final_aget_state), \
             patch.object(agent, "get_state_snapshot", side_effect=fake_get_state_snapshot):
            input_data = RunAgentInput(
                thread_id="thread-1",
                run_id="run-1",
                messages=[],
                state={"plan_results": []},
                tools=[],
                context=[],
                forwarded_props={},
            )
            snapshots = []
            async for ev in agent._handle_stream_events(input_data):
                if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT:
                    snapshots.append(
                        ev.model_copy(deep=True).snapshot
                        if hasattr(ev, "model_copy")
                        else dict(ev.snapshot)
                    )

        seqs = [snap.get("plan_results") for snap in snapshots if isinstance(snap, dict)]
        self.assertNotIn(
            [{"id": 1}, {"id": 1}],
            seqs,
            f"inner subgraph write must not be reduced again at the parent, got {seqs!r}",
        )

    async def test_compiled_subgraph_does_not_double_count_reducer_write(self):
        # The worker shares the parent node's name in the second case, so
        # name checks alone cannot tell the levels apart. A non-empty start
        # pins the mirror to LangGraph's own result: the parent reduces the
        # child's full state, so the checkpoint holds [5, 5, 1].
        for worker_name, start in (
            ("child_worker", []),
            ("child", []),
            ("child_worker", [5]),
            ("child", [5]),
        ):
            with self.subTest(worker_name=worker_name, start=start):
                await self._check_compiled_subgraph(worker_name, start)

    async def _check_compiled_subgraph(self, worker_name, start):
        try:
            from typing import Annotated, TypedDict

            from ag_ui.core import UserMessage
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.graph import END, START, StateGraph

            from ag_ui_langgraph.agent import LangGraphAgent
        except ImportError as exc:
            self.skipTest(f"langgraph compiled-subgraph helpers unavailable: {exc}")

        class State(TypedDict):
            plan_results: Annotated[list, operator.add]
            status: str

        def child_worker(_state: State):
            return {"plan_results": [1]}

        def set_status(_state: State):
            return {"status": "done"}

        child = StateGraph(State)
        child.add_node(worker_name, child_worker)
        child.add_edge(START, worker_name)
        child.add_edge(worker_name, END)

        parent = StateGraph(State)
        parent.add_node("child", child.compile())
        parent.add_node("set_status", set_status)
        parent.add_edge(START, "child")
        parent.add_edge("child", "set_status")
        parent.add_edge("set_status", END)
        graph = parent.compile(checkpointer=InMemorySaver())

        thread_id = f"thread-subgraph-{worker_name}-{len(start)}"
        agent = LangGraphAgent(name="subgraph", graph=graph, emit_raw_events=False)
        input_data = RunAgentInput(
            thread_id=thread_id,
            run_id="run-subgraph",
            messages=[UserMessage(id="m1", role="user", content="go")],
            state={"plan_results": list(start), "status": "old"},
            tools=[],
            context=[],
            forwarded_props={},
        )
        emitted = [ev async for ev in agent.run(input_data)]
        snapshots = [
            ev.snapshot
            for ev in emitted
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT
        ]
        saved = (
            await graph.aget_state({"configurable": {"thread_id": thread_id}})
        ).values["plan_results"]
        self.assertEqual(saved, start + start + [1] if start else [1])

        # Exclude the final checkpoint snapshot, which is correct either way.
        intermediate = [
            (snap.get("plan_results"), snap.get("status"))
            for snap in snapshots[:-1]
            if isinstance(snap, dict)
        ]
        seqs = [seq for seq, _status in intermediate]
        self.assertTrue(
            all(seq in (start, saved) for seq in seqs),
            f"every streamed value must be the start or the saved state {saved!r}, got {seqs!r}",
        )
        # The parent subgraph exit and the later status-only node both
        # stream the saved value before the run completes.
        self.assertIn((saved, "old"), intermediate)
        self.assertIn((saved, "done"), intermediate)


async def _stream_state_snapshots(
    agent, stream_events, initial_state, *, final_state=None, intermediate_state=None, cancel=False
):
    async def fake_stream():
        for ev in stream_events:
            yield ev
        if cancel:
            raise asyncio.CancelledError

    async def fake_prepare(*_args, **_kwargs):
        return {
            "stream": fake_stream(),
            "state": initial_state,
            "config": {"configurable": {"thread_id": "thread-1"}},
        }

    def fake_get_state_snapshot(state):
        if isinstance(state, dict):
            return state
        return getattr(state, "values", {}) or {}

    final = MagicMock()
    final.values = dict(initial_state if final_state is None else final_state)
    final.tasks = []
    final.next = []
    final.metadata = {"writes": {}}

    get_checkpoint = AsyncMock(return_value=final)
    if intermediate_state is not None:
        intermediate = MagicMock(values=intermediate_state)
        get_checkpoint.side_effect = [final, intermediate, final, final]

    with patch.object(agent, "prepare_stream", AsyncMock(side_effect=fake_prepare)), \
         patch.object(agent.graph, "aget_state", get_checkpoint), \
         patch.object(agent, "get_state_snapshot", side_effect=fake_get_state_snapshot):
        input_data = RunAgentInput(
            thread_id="thread-1",
            run_id="run-1",
            messages=[],
            state={},
            tools=[],
            context=[],
            forwarded_props={},
        )
        snapshots = []
        try:
            async for ev in agent._handle_stream_events(input_data):
                if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT:
                    snapshots.append(ev.model_copy(deep=True).snapshot)
        except asyncio.CancelledError:
            if not cancel:
                raise
        else:
            if cancel:
                raise AssertionError("expected stream cancellation")
        if intermediate_state is not None and get_checkpoint.await_count != 4:
            raise AssertionError(f"Expected four checkpoint reads, got {get_checkpoint.await_count}")
        return snapshots


class TestReducerLoopEdges(unittest.IsolatedAsyncioTestCase):
    async def test_messages_channel_keeps_node_output_not_full_history(self):
        """add_messages is a BinaryOperatorAggregate too. The reducer loop skips it
        so the streamed snapshot still carries the node's new messages."""
        from langchain_core.messages import AIMessage, HumanMessage

        old, new = HumanMessage(content="old", id="m-old"), AIMessage(content="new", id="m-new")
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {
            "messages": MagicMock(operator=operator.add),
            "plan_results": MagicMock(operator=operator.add),
        }
        snapshots = await _stream_state_snapshots(
            agent,
            [
                _chain_start("worker"),
                _chain_end(
                    "worker",
                    {"messages": [new], "plan_results": [{"id": 2}]},
                ),
            ],
            {"messages": [old], "plan_results": [{"id": 1}]},
        )
        self.assertEqual([m.id for m in snapshots[0]["messages"]], ["m-new"])
        self.assertEqual(snapshots[0]["plan_results"], [{"id": 1}, {"id": 2}])

    async def _failed_reducer_snapshots(
        self, later_events, *, cancel=False, error=False, final_ids=(1, 2)
    ):
        # Model a stream-local reducer failure only. The graph can still
        # produce an authoritative checkpoint after the stream.
        def merge(old, new):
            if new == [{"id": 2}]:
                raise ValueError("bad reducer")
            return old + new

        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {"plan_results": MagicMock(operator=merge)}
        events = [
            _chain_start("worker"),
            _chain_end("worker", {"plan_results": [{"id": 2}]}),
            *later_events,
        ]
        if error:
            events.append({"event": "error", "data": {"message": "stream failed"}})
        final = {"plan_results": [{"id": i} for i in final_ids]}
        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as logs:
            snapshots = await _stream_state_snapshots(
                agent,
                events,
                {"plan_results": [{"id": 1}]},
                final_state=final,
                cancel=cancel,
            )
        joined = "\n".join(logs.output)
        self.assertIn("plan_results", joined)
        self.assertIn("bad reducer", joined)
        # Assert the complete client event sequence, not an internal flag:
        # no state snapshot based on the broken accumulator may escape.
        self.assertEqual(
            [_ids(snap) for snap in snapshots],
            [] if cancel or error else [list(final_ids)],
        )

    async def test_reducer_failure_logs_warning_and_recovers_at_checkpoint(self):
        await self._failed_reducer_snapshots([])

    async def test_reducer_failure_survives_scalar_update_and_early_cancellation(self):
        events = [
            _chain_start("status"),
            _chain_end("status", {"status": "done"}),
        ]
        await self._failed_reducer_snapshots(events, cancel=True)

    async def test_reducer_failure_survives_scalar_update_and_stream_error(self):
        events = [
            _chain_start("status"),
            _chain_end("status", {"status": "done"}),
        ]
        await self._failed_reducer_snapshots(events, error=True)

    async def test_reducer_failure_survives_later_successful_merge(self):
        events = [
            _chain_start("worker2"),
            _chain_end("worker2", {"plan_results": [{"id": 3}]}),
        ]
        await self._failed_reducer_snapshots(events, final_ids=(1, 2, 3))

    async def test_only_checkpoint_snapshots_stream_after_repeated_failures(self):
        def merge(old, new):
            if new in ([{"id": 2}], [{"id": 4}]):
                raise ValueError("bad reducer")
            return old + new

        agent = make_agent(subgraph_names=["child"], emit_raw_events=False)
        agent.graph.channels = {"plan_results": MagicMock(operator=merge)}
        events = [
            _chain_start("worker"),
            _chain_end("worker", {"plan_results": [{"id": 2}]}),
            _chain_start("child"),
            _chain_end("child", {"plan_results": [{"id": 3}]}),
            _chain_start("child"),
            _chain_end("child", {"plan_results": [{"id": 4}], "status": "done"}),
        ]
        intermediate = {"plan_results": [{"id": 1}, {"id": 2}]}
        final = {"plan_results": [{"id": i} for i in range(1, 5)], "status": "done"}

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as logs:
            snapshots = await _stream_state_snapshots(
                agent, events, {"plan_results": [{"id": 1}]},
                final_state=final, intermediate_state=intermediate,
            )

        warnings = [line for line in logs.output if "bad reducer" in line]
        self.assertEqual(len(warnings), 2)
        self.assertEqual(snapshots, [intermediate, final])

    async def test_manual_state_still_streams_after_reducer_failure(self):
        def merge(_old, _new):
            raise ValueError("bad reducer")

        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {"plan_results": MagicMock(operator=merge)}
        emitted_state = {"plan_results": [{"id": 1}, {"id": 2}], "status": "manual"}
        events = [
            _chain_start("worker"),
            _chain_end("worker", {"plan_results": [{"id": 2}]}),
            {"event": "on_custom_event", "name": "manually_emit_state", "data": emitted_state},
            {"event": "on_custom_event", "name": "progress", "data": {}},
        ]

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING"):
            snapshots = await _stream_state_snapshots(
                agent, events, {"plan_results": [{"id": 1}]}, cancel=True,
            )

        # The explicit event and the existing non-exit diff both have the
        # manually supplied payload as their source.
        self.assertEqual(snapshots, [emitted_state, emitted_state])

    async def test_reducer_failure_survives_tool_resets(self):
        from langchain_core.messages import AIMessageChunk, ToolMessage
        from langgraph.types import Command

        tool_message = ToolMessage(content="Done", tool_call_id="tc1", name="tool")
        prediction = _chain_start("model")
        prediction["event"] = "on_chat_model_stream"
        prediction["metadata"]["predict_state"] = [
            {"tool": "tool", "state_key": "plan_results", "tool_argument": "results"},
        ]
        prediction["data"]["chunk"] = AIMessageChunk(
            id="prediction", content="",
            tool_call_chunks=[{"name": "tool", "args": "", "id": "tc1", "index": 0}],
        )
        for event_type, data in (
            ("on_tool_end", {"output": Command(update={"messages": [tool_message]})}),
            ("on_tool_end", {"output": tool_message}),
            ("on_tool_error", {"error": RuntimeError("tool failed")}),
        ):
            for cancel in (False, True):
                with self.subTest(
                    event_type=event_type, output_type=type(data.get("output")), cancel=cancel
                ):
                    # The model exit suppresses snapshots for predict_state.
                    # The tool event re-enables them before a messages-only exit.
                    tool_event = {
                        "event": event_type,
                        "name": "tool",
                        "run_id": "tool-run",
                        "metadata": {"langgraph_node": "tools"},
                        "data": data,
                    }
                    await self._failed_reducer_snapshots(
                        [
                            _chain_start("model"),
                            prediction,
                            _chain_end("model", {"messages": []}),
                            _chain_start("tools"),
                            tool_event,
                            _chain_end("tools", {"messages": []}),
                        ],
                        cancel=cancel,
                    )

    async def test_named_runnable_node_write_is_not_dropped(self):
        """Node name differs from the run name (named runnable as a node)."""
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = {"plan_results": MagicMock(operator=operator.add)}
        snapshots = await _stream_state_snapshots(
            agent,
            [
                _chain_start("supervisor"),
                _chain_end("supervisor", {"plan_results": [{"id": 2}]}, name="hotels_agent"),
            ],
            {"plan_results": [{"id": 1}]},
        )
        self.assertEqual(snapshots[0]["plan_results"], [{"id": 1}, {"id": 2}])

    async def test_named_runnable_node_real_graph(self):
        try:
            from typing import Annotated, TypedDict

            from ag_ui.core import UserMessage
            from langchain_core.runnables import RunnableLambda
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.graph import END, START, StateGraph

            from ag_ui_langgraph.agent import LangGraphAgent
        except ImportError as exc:
            self.skipTest(f"langgraph helpers unavailable: {exc}")

        class State(TypedDict):
            plan_results: Annotated[list, operator.add]

        def leaf(_state: State):
            return {"plan_results": [{"id": 1}]}

        builder = StateGraph(State)
        builder.add_node("supervisor", RunnableLambda(leaf).with_config(run_name="hotels_agent"))
        builder.add_edge(START, "supervisor")
        builder.add_edge("supervisor", END)
        graph = builder.compile(checkpointer=InMemorySaver())

        agent = LangGraphAgent(name="named", graph=graph, emit_raw_events=False)
        input_data = RunAgentInput(
            thread_id="thread-named",
            run_id="run-named",
            messages=[UserMessage(id="m1", role="user", content="go")],
            state={"plan_results": [{"id": 0}]},
            tools=[],
            context=[],
            forwarded_props={},
        )
        emitted = [ev async for ev in agent.run(input_data)]
        snapshots = [
            ev.snapshot
            for ev in emitted
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT
        ]
        seqs = [_ids(snap) for snap in snapshots[:-1] if _ids(snap)]
        self.assertIn([0, 1], seqs, f"named runnable write must stream, got {seqs!r}")
        self.assertNotIn([0, 1, 1], seqs)


def _real_channels(**reducers):
    """Channels from a compiled LangGraph graph, one reducer channel per key."""
    from typing import Annotated, TypedDict

    from langgraph.graph import StateGraph

    State = TypedDict("State", {k: Annotated[list, op] for k, op in reducers.items()})
    graph = StateGraph(State)
    graph.add_node("noop", lambda _state: {})
    graph.set_entry_point("noop")
    return {k: graph.compile().channels[k] for k in reducers}


async def _snapshots(agent, events, state):
    async def fake_stream():
        for ev in events:
            yield ev

    async def fake_prepare(*_args, **_kwargs):
        return {
            "stream": fake_stream(),
            "state": state,
            "config": {"configurable": {"thread_id": "thread-1"}},
        }

    async def final_aget_state(_config=None):
        snap = MagicMock()
        snap.values = {}
        snap.tasks = []
        snap.next = []
        snap.metadata = {"writes": {}}
        return snap

    input_data = RunAgentInput(
        thread_id="thread-1", run_id="run-1", messages=[], state={},
        tools=[], context=[], forwarded_props={},
    )
    snapshots = []
    with patch.object(agent, "prepare_stream", AsyncMock(side_effect=fake_prepare)), \
         patch.object(agent.graph, "aget_state", side_effect=final_aget_state), \
         patch.object(agent, "get_state_snapshot", side_effect=lambda s: s if isinstance(s, dict) else {}):
        async for ev in agent._handle_stream_events(input_data):
            if ev is not None and getattr(ev, "type", None) == EventType.STATE_SNAPSHOT:
                snapshots.append(ev.model_copy(deep=True).snapshot)
    return snapshots


class TestReducerChannelEdgeCases(unittest.IsolatedAsyncioTestCase):
    async def test_first_write_goes_through_the_reducer(self):
        """A key missing from the request starts from the channel's initial value, like LangGraph."""
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = _real_channels(ids=lambda left, right: sorted(set(left) | set(right)))

        snapshots = await _snapshots(
            agent,
            [_chain_start("worker"), _chain_end("worker", {"ids": [2, 2, 1]})],
            state={},
        )

        self.assertEqual(snapshots[0]["ids"], [1, 2])

    async def test_in_place_reducer_does_not_mutate_the_input_state(self):
        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = _real_channels(items=operator.iadd)
        items = ["a"]

        snapshots = await _snapshots(
            agent,
            [_chain_start("worker"), _chain_end("worker", {"items": ["b"]})],
            state={"items": items},
        )

        self.assertEqual(snapshots[0]["items"], ["a", "b"])
        self.assertEqual(items, ["a"])

    async def test_in_place_reducer_keeps_nested_input_values_intact(self):
        def extend_first_group(left, right):
            left[0].extend(right[0])
            return left

        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = _real_channels(groups=extend_first_group)
        groups = [["a"]]

        snapshots = await _snapshots(
            agent,
            [_chain_start("worker"), _chain_end("worker", {"groups": [["b"]]})],
            state={"groups": groups},
        )

        self.assertEqual(snapshots[0]["groups"], [["a", "b"]])
        self.assertEqual(groups, [["a"]])


class TestNestedRunnablesOnARealGraph(unittest.IsolatedAsyncioTestCase):
    async def test_two_nested_lambdas_do_not_double_count(self):
        """worker -> outer lambda -> leaf lambda. The leaf's chain end has tags=[]."""
        from typing import Annotated, TypedDict

        from langchain_core.runnables import RunnableLambda
        from langgraph.graph import StateGraph

        class State(TypedDict):
            plan_results: Annotated[list, operator.add]

        leaf = RunnableLambda(lambda _x: {"plan_results": [1]}, name="leaf")
        outer = RunnableLambda(lambda x: leaf.invoke(x), name="outer")
        graph = StateGraph(State)
        graph.add_node("worker", lambda state: outer.invoke(state))
        graph.set_entry_point("worker")
        compiled = graph.compile()
        events = [
            ev async for ev in compiled.astream_events({"plan_results": []}, version="v2")
            if ev["event"] in ("on_chain_start", "on_chain_end")
        ]
        self.assertIn([], [ev.get("tags") for ev in events if ev["name"] == "leaf"])

        agent = make_agent(emit_raw_events=False)
        agent.graph.channels = compiled.channels
        snapshots = await _snapshots(agent, events, state={"plan_results": []})

        streamed = [snap["plan_results"] for snap in snapshots if "plan_results" in snap]
        self.assertEqual(streamed, [[1]])
