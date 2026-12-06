"""End-to-end regression for the recursive-input-model review finding.

A recursive Pydantic input model makes LangGraph surface the graph's input
schema as ``{"$ref": "#/$defs/Model", "$defs": {...}}`` — the declared fields
live behind the top-level ``$ref``. Reading only top-level ``properties``
yielded an empty declared-key list, and the forwardedProps filter silently
dropped declared inputs: the base delivered an explicit ``False`` display
preference while this head used the graph's default of ``True``.

These tests run a real graph and check that an explicit value sent through
``forwardedProps`` reaches the graph.
"""

from typing import Any, List, Optional

import pytest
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


def _recursive_client(seen: list) -> TestClient:
    def record(state: RecursiveInput) -> dict:
        seen.append(getattr(state, "display_preference", None))
        return {}

    builder = StateGraph(RecursiveInput)
    builder.add_node("record", record)
    builder.add_edge(START, "record")
    builder.add_edge("record", END)

    app = FastAPI()
    add_langgraph_fastapi_endpoint(
        app,
        LangGraphAgent(
            name="recursive", graph=builder.compile(checkpointer=MemorySaver())
        ),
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


def test_explicit_false_reaches_the_graph():
    """An explicit ``display_preference: False`` must reach the graph instead
    of being silently dropped in favor of the model default."""
    seen: list = []
    client = _recursive_client(seen)

    response = client.post(
        "/agent", json=_body("t1", "r1", {"display_preference": False})
    )

    assert response.status_code == 200
    assert seen == [False]


def test_explicit_true_reaches_the_graph():
    """The explicit ``True`` value passes too (not just the falsy case)."""
    seen: list = []
    client = _recursive_client(seen)

    response = client.post(
        "/agent", json=_body("t1", "r1", {"display_preference": True})
    )

    assert response.status_code == 200
    assert seen == [True]


def test_undeclared_keys_are_still_dropped():
    """The trust boundary holds: keys the schema never declares stay out."""
    seen: list = []
    client = _recursive_client(seen)

    response = client.post(
        "/agent",
        json=_body("t1", "r1", {"display_preference": False, "internal_flag": "x"}),
    )

    assert response.status_code == 200
    # The node ran and saw the declared setting; the undeclared key never
    # became a state write.
    assert seen == [False]
