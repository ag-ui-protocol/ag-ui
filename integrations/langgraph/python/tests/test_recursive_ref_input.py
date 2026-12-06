"""End-to-end regression for the recursive-input-model review finding.

A recursive Pydantic input model makes LangGraph surface the graph's input
schema as ``{"$ref": "#/$defs/Model", "$defs": {...}}`` — the declared fields
live behind the top-level ``$ref``. Reading only top-level ``properties``
yielded an empty declared-key list, and the forwardedProps filter silently
dropped declared inputs: the base delivered an explicit ``False`` display
preference while this head used the graph's default of ``True``.

These tests run a real graph and check that an explicit value sent through
``forwardedProps`` reaches the graph. They live in a ``unittest.TestCase``
subclass because the CI lanes collect tests with
``python -m unittest discover tests -v``, which does not pick up
module-level test functions.
"""

import functools
import unittest
from typing import Any, List, Optional

from pydantic import BaseModel

from fastapi import FastAPI
from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph

from ag_ui_langgraph import LangGraphAgent, add_langgraph_fastapi_endpoint


class RecursiveInput(BaseModel):
    """Input model that references itself, so its JSON schema hides the
    declared fields behind a top-level ``$ref``."""

    messages: List[Any]
    display_preference: bool = True
    child: Optional["RecursiveInput"] = None


class _InputCapturingGraphProxy:
    """Forward everything to the real graph, but record the input passed to
    ``astream_events`` so tests can assert on the streamed input itself.

    ``astream_events`` keeps the real graph's signature via ``functools.wraps``
    so the agent's signature probing still sees the underlying API.
    """

    def __init__(self, graph, captured: list):
        self._graph = graph
        original = graph.astream_events

        @functools.wraps(original)
        def astream_events(**kwargs):
            captured.append(kwargs.get("input"))
            return original(**kwargs)

        self.astream_events = astream_events

    def __getattr__(self, name):
        return getattr(self._graph, name)


def _recursive_client(seen: list, captured: Optional[list] = None) -> TestClient:
    def record(state: RecursiveInput) -> dict:
        seen.append(getattr(state, "display_preference", None))
        return {}

    builder = StateGraph(RecursiveInput)
    builder.add_node("record", record)
    builder.add_edge(START, "record")
    builder.add_edge("record", END)

    graph = builder.compile(checkpointer=MemorySaver())
    if captured is not None:
        graph = _InputCapturingGraphProxy(graph, captured)

    app = FastAPI()
    add_langgraph_fastapi_endpoint(
        app,
        LangGraphAgent(name="recursive", graph=graph),
        "/agent",
    )
    return TestClient(app)


def _body(thread_id: str, run_id: str, forwarded_props: dict) -> dict:
    return {
        "threadId": thread_id,
        "runId": run_id,
        "state": {"messages": []},
        "tools": [],
        "context": [],
        "messages": [{"id": f"m-{run_id}", "role": "user", "content": "go"}],
        "forwardedProps": forwarded_props,
    }


class RecursiveGraphRegressionTests(unittest.TestCase):
    """The recursive-``$ref`` schema must not silently drop declared inputs."""

    def test_explicit_false_reaches_the_graph(self):
        """An explicit ``display_preference: False`` must reach the graph
        instead of being silently dropped in favor of the model default."""
        seen: list = []
        client = _recursive_client(seen)

        response = client.post(
            "/agent", json=_body("t1", "r1", {"display_preference": False})
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(seen, [False])

    def test_explicit_true_reaches_the_graph(self):
        """The explicit ``True`` value passes too (not just the falsy case)."""
        seen: list = []
        client = _recursive_client(seen)

        response = client.post(
            "/agent", json=_body("t1", "r1", {"display_preference": True})
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(seen, [True])

    def test_undeclared_keys_are_still_dropped(self):
        """The trust boundary holds: keys the schema never declares stay out
        of the input streamed to the graph, not just out of the node state."""
        seen: list = []
        captured: list = []
        client = _recursive_client(seen, captured)

        response = client.post(
            "/agent",
            json=_body("t1", "r1", {"display_preference": False, "internal_flag": "x"}),
        )

        self.assertEqual(response.status_code, 200)
        # The node ran and saw the declared setting; the undeclared key never
        # became a state write.
        self.assertEqual(seen, [False])
        # The input streamed to the compiled graph excludes the undeclared
        # key while retaining the explicit declared setting — this checks
        # endpoint filtering, not only the helper's membership logic.
        self.assertTrue(captured, "expected the graph to receive a streamed input")
        streamed_input = captured[-1]
        self.assertIsInstance(streamed_input, dict)
        self.assertNotIn("internal_flag", streamed_input)
        self.assertIs(streamed_input.get("display_preference"), False)


if __name__ == "__main__":
    unittest.main()
