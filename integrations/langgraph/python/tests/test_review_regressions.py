"""Tests for the two LangGraph compatibility regressions reported in review
of PR #3579, plus the alias-handling Major from the bot review.

Regression 1 — missing input schema metadata silently dropped valid settings:
when the graph's input schema could not be introspected, the filter fell back
to the constant keys and silently dropped client-supplied forwardedProps the
graph would otherwise have received. The fix surfaces a clear error instead.

Regression 2 — optional context metadata could break schema lookup: the
``context_schema`` attribute access sat outside the guarded block, so a
property getter raising an introspection-class error (e.g. ValueError)
escaped and failed the whole run. The fix guards the lookup and preserves
the keys already discovered.

Alias handling — the input schema may expose Pydantic field aliases in their
original camelCase form while client keys are normalized to snake_case; the
exact-membership filter dropped such values. The fix accepts each declared
input key in both its declared and normalized form.
"""

import unittest
from typing import Annotated, Any, List, Optional
from unittest.mock import MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph
from typing_extensions import TypedDict

from pydantic import BaseModel

from ag_ui_langgraph import LangGraphAgent, add_langgraph_fastapi_endpoint
from ag_ui_langgraph.utils import (
    filter_forwarded_props,
    validate_forwarded_props_for_unresolved_schema,
)


CONSTANT_KEYS = ["messages", "tools"]


class GateState(TypedDict, total=False):
    messages: Annotated[list, "merge"]
    approved: bool
    result: str


class GateInput(TypedDict, total=False):
    messages: Annotated[list, "merge"]


def _endpoint_client(graph):
    app = FastAPI()
    add_langgraph_fastapi_endpoint(app, LangGraphAgent(name="gate", graph=graph), "/agent")
    return TestClient(app)


def _continue_body(thread_id, run_id, state, forwarded_props, messages=None):
    return {
        "threadId": thread_id,
        "runId": run_id,
        "state": state,
        "tools": [],
        "context": [],
        "messages": (
            [{"id": f"m-{run_id}", "role": "user", "content": "go"}]
            if messages is None
            else messages
        ),
        "forwardedProps": forwarded_props,
    }


class TestAliasAwareFilter(unittest.TestCase):
    """Regression: alias-declared inputs were dropped by exact matching."""

    def test_alias_key_survives_filter(self):
        """Schema exposes the camelCase alias; the client key arrives
        normalized to snake_case and must survive the filter."""
        schema_keys = {"input": ["messages", "retrievalResults"]}
        filtered = filter_forwarded_props(
            {"retrieval_results": ["doc"], "messages": []}, schema_keys
        )
        self.assertEqual(filtered, {"retrieval_results": ["doc"], "messages": []})

    def test_declared_snake_case_key_still_passes(self):
        """A schema key already in snake_case keeps working unchanged."""
        schema_keys = {"input": ["messages", "retrieval_results"]}
        filtered = filter_forwarded_props({"retrieval_results": ["doc"]}, schema_keys)
        self.assertEqual(filtered, {"retrieval_results": ["doc"]})

    def test_undeclared_keys_still_dropped_with_alias_handling(self):
        """Alias awareness must not widen the boundary to undeclared keys."""
        schema_keys = {"input": ["messages", "retrievalResults"]}
        filtered = filter_forwarded_props(
            {"internal_flag": True, "retrieval_results": ["doc"]}, schema_keys
        )
        self.assertEqual(filtered, {"retrieval_results": ["doc"]})

    def test_multi_word_alias_normalization(self):
        """camel_to_snake inserts underscores at each capital, so
        ``displayPreference`` accepts ``display_preference``."""
        schema_keys = {"input": ["displayPreference"]}
        filtered = filter_forwarded_props({"display_preference": "dark"}, schema_keys)
        self.assertEqual(filtered, {"display_preference": "dark"})


class TestUnresolvedInputSchema(unittest.TestCase):
    """Regression 1: unresolved input schema must not silently drop settings."""

    def test_get_schema_keys_marks_input_unresolved(self):
        """A failing input introspection is flagged via ``input_resolved``."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.side_effect = AttributeError("no schema")
        agent = LangGraphAgent(name="test", graph=graph)
        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING"):
            keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        self.assertIs(keys["input_resolved"], False)

    def test_get_schema_keys_marks_input_resolved(self):
        """A successful introspection is flagged via ``input_resolved``."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"properties": {"messages": {}}}
        graph.get_output_jsonschema.return_value = {"properties": {"messages": {}}}
        agent = LangGraphAgent(name="test", graph=graph)
        keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        self.assertIs(keys["input_resolved"], True)

    def test_unresolved_schema_with_client_props_raises_clear_error(self):
        """Non-reserved forwardedProps under an unresolved input schema must
        surface a clear error naming the keys, not be silently dropped."""
        forwarded = {"display_preference": "dark", "node_name": "agent"}
        with self.assertRaises(ValueError) as ctx:
            validate_forwarded_props_for_unresolved_schema(
                forwarded, {"input": CONSTANT_KEYS, "input_resolved": False}
            )
        message = str(ctx.exception)
        self.assertIn("display_preference", message)
        self.assertIn("input schema", message)
        # The reserved key is not implicated in the error.
        self.assertNotIn("node_name", message)

    def test_unresolved_schema_with_only_reserved_props_passes(self):
        """Reserved keys alone never need the input schema to be resolvable."""
        forwarded = {"node_name": "agent", "stream_subgraphs": False}
        validate_forwarded_props_for_unresolved_schema(
            forwarded, {"input": CONSTANT_KEYS, "input_resolved": False}
        )

    def test_unresolved_schema_with_no_props_passes(self):
        """Runs without client forwardedProps keep the fallback behavior."""
        validate_forwarded_props_for_unresolved_schema(
            {}, {"input": CONSTANT_KEYS, "input_resolved": False}
        )

    def test_resolved_schema_never_raises(self):
        """A resolved input schema never triggers the guard."""
        validate_forwarded_props_for_unresolved_schema(
            {"display_preference": "dark"},
            {"input": ["messages"], "input_resolved": True},
        )


class _RecursiveInput(BaseModel):
    """Input model that references itself.

    A self-referencing Pydantic model makes LangGraph surface the input
    schema as ``{"$ref": "#/$defs/...", "$defs": {...}}`` — the declared
    fields live behind the top-level ``$ref``, not in top-level
    ``properties``.
    """

    messages: List[Any]
    display_preference: bool = True
    child: Optional["_RecursiveInput"] = None


class TestRecursiveRefInputSchema(unittest.TestCase):
    """Regression: a recursive Pydantic input model hid its declared fields
    behind a top-level ``$ref``; the lookup treated that schema as resolved
    with no application keys, so the filter silently dropped declared
    inputs."""

    def _agent_with_recursive_schema(self):
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = _RecursiveInput.model_json_schema()
        graph.get_output_jsonschema.return_value = {"properties": {"messages": {}}}
        return LangGraphAgent(name="test", graph=graph)

    def test_recursive_ref_schema_keys_are_resolved(self):
        """Declared keys are read from the referenced schema, not lost."""
        agent = self._agent_with_recursive_schema()
        keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        self.assertIs(keys["input_resolved"], True)
        self.assertIn("display_preference", keys["input"])
        self.assertIn("child", keys["input"])

    def test_explicit_declared_value_survives_the_filter(self):
        """An explicit declared setting passes the forwardedProps filter."""
        agent = self._agent_with_recursive_schema()
        keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        filtered = filter_forwarded_props({"display_preference": False}, keys)
        self.assertEqual(filtered, {"display_preference": False})

    def test_dangling_ref_marks_input_unresolved(self):
        """A ``$ref`` that cannot be resolved falls back to the clear
        schema error instead of filtering against an empty key list."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"$ref": "#/$defs/Missing"}
        graph.get_output_jsonschema.return_value = {"properties": {"messages": {}}}
        agent = LangGraphAgent(name="test", graph=graph)
        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING"):
            keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        self.assertIs(keys["input_resolved"], False)


class _RecursiveOutput(BaseModel):
    """Output model that references itself, so its JSON schema hides the
    declared fields behind a top-level ``$ref``."""

    messages: List[Any]
    display_preference: bool = True
    child: Optional["_RecursiveOutput"] = None


class TestRecursiveRefOutputSchema(unittest.TestCase):
    """Regression: a recursive Pydantic output model hid its declared fields
    behind a top-level ``$ref``; the state-snapshot filter read an empty
    output key list, treated it as "nothing to filter" and leaked internal
    state to the client."""

    def _agent_with_recursive_output_schema(self):
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"properties": {"messages": {}}}
        graph.get_output_jsonschema.return_value = _RecursiveOutput.model_json_schema()
        return LangGraphAgent(name="test", graph=graph)

    def test_recursive_ref_output_keys_are_resolved(self):
        """Declared output keys are read from the referenced schema."""
        agent = self._agent_with_recursive_output_schema()
        keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        self.assertIn("display_preference", keys["output"])
        self.assertIn("child", keys["output"])

    def test_state_snapshot_filters_internal_state_again(self):
        """The state snapshot drops keys the output schema never declares."""
        agent = self._agent_with_recursive_output_schema()
        agent.active_run = {"id": "r1", "mode": "start", "schema_keys": agent.get_schema_keys({"configurable": {"thread_id": "t1"}})}
        snapshot = agent.get_state_snapshot(
            {"messages": [], "display_preference": True, "internal_flag": "secret"}
        )
        self.assertNotIn("internal_flag", snapshot)
        self.assertIn("messages", snapshot)
        self.assertIn("display_preference", snapshot)

    def test_dangling_output_ref_falls_back_to_constant_keys(self):
        """An unresolvable output ``$ref`` falls back to the two constant
        keys ``messages`` and ``tools`` (so state snapshots stay filtered
        to those keys) instead of filtering against an empty key list."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"properties": {"messages": {}}}
        graph.get_output_jsonschema.return_value = {"$ref": "#/$defs/Missing"}
        agent = LangGraphAgent(name="test", graph=graph)
        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING"):
            keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})
        # Only the integration's constant keys survive; no declared output
        # keys were fabricated from the dangling reference.
        self.assertEqual(keys["output"], CONSTANT_KEYS)


class _ContextRaisingGraph:
    """Graph whose ``context_schema`` property getter raises ValueError."""

    def __init__(self):
        self.config_specs = []
        self.nodes = {}

    def get_input_jsonschema(self, config):
        return {"properties": {"messages": {}}}

    def get_output_jsonschema(self, config):
        return {"properties": {"messages": {}}}

    def get_config_jsonschema(self):
        return {"properties": {"thread_id": {}}}

    @property
    def context_schema(self):
        raise ValueError("context schema unavailable")


class TestContextSchemaAttributeGuard(unittest.TestCase):
    """Regression 2: a raising ``context_schema`` getter failed the run."""

    def test_raising_context_getter_preserves_discovered_keys(self):
        """The ValueError from the property getter must be contained: keys
        already discovered (input/output/config) are preserved and the
        context keys fall back to empty, matching the guarded behavior of
        every other introspection failure."""
        agent = LangGraphAgent(name="test", graph=_ContextRaisingGraph())
        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as log_ctx:
            keys = agent.get_schema_keys({"configurable": {"thread_id": "t1"}})

        self.assertEqual(keys["input"], ["messages", *CONSTANT_KEYS])
        self.assertEqual(keys["output"], ["messages", *CONSTANT_KEYS])
        self.assertEqual(keys["config"], ["thread_id"])
        self.assertEqual(keys["context"], [])
        self.assertIs(keys["input_resolved"], True)
        self.assertIn("ValueError", "\n".join(log_ctx.output))


class TestContinueRunSkipsForwardedPropsValidation(unittest.TestCase):
    """Review regression: a continue run streams no input, so forwardedProps
    never reach the graph — validating them against an unresolved input
    schema failed continue runs whose forwardedProps could not reach the
    graph anyway. Validation must apply to start runs only; a continue
    promoted to "start" by changed input keys keeps it.

    These tests drive the real endpoint with the input-schema introspection
    forced to fail (``input_resolved=False``), the exact condition under
    which the guard raises.
    """

    UNRESOLVED = {
        "input": ["messages", "tools"],
        "output": ["messages", "tools"],
        "input_resolved": False,
    }

    def _client(self, ran):
        builder = StateGraph(GateState, input_schema=GateInput)

        def check_permission(state):
            ran.append("check_permission")
            return {"approved": False}

        def route(state):
            return "sensitive_action" if state.get("approved") else END

        def sensitive_action(state):
            ran.append("sensitive_action")
            return {"result": "secret released"}

        builder.add_node("check_permission", check_permission)
        builder.add_node("sensitive_action", sensitive_action)
        builder.add_conditional_edges(
            "check_permission", route, ["sensitive_action", END]
        )
        builder.add_edge(START, "check_permission")
        builder.add_edge("sensitive_action", END)
        return _endpoint_client(builder.compile(checkpointer=MemorySaver()))

    def test_continue_with_unresolved_schema_and_client_props_does_not_error(self):
        """A continue run with non-reserved forwardedProps under an
        unresolved input schema must run, not raise RUN_ERROR."""
        ran: list[str] = []
        client = self._client(ran)
        first = client.post("/agent", json=_continue_body("t", "r1", {}, {}))
        assert first.status_code == 200
        assert ran == ["check_permission"]

        ran.clear()
        with patch.object(LangGraphAgent, "get_schema_keys", return_value=dict(self.UNRESOLVED)):
            second = client.post(
                "/agent",
                json=_continue_body(
                    "t",
                    "r2",
                    {},
                    {"node_name": "check_permission", "displayPreference": "dark"},
                    messages=[],
                ),
            )
        self.assertEqual(second.status_code, 200)
        self.assertNotIn("RUN_ERROR", second.text)
        self.assertNotIn("Cannot validate forwardedProps", second.text)

    def test_continue_promoted_to_start_still_validates(self):
        """When the continue changes input-schema keys it is promoted to a
        start run — the unresolved-schema guard must still raise."""
        ran: list[str] = []
        client = self._client(ran)
        first = client.post("/agent", json=_continue_body("t", "r1", {}, {}))
        assert first.status_code == 200

        ran.clear()
        with patch.object(LangGraphAgent, "get_schema_keys", return_value=dict(self.UNRESOLVED)):
            second = client.post(
                "/agent",
                json=_continue_body(
                    "t",
                    "r2",
                    {"messages": ["changed"]},
                    {"node_name": "check_permission", "displayPreference": "dark"},
                ),
            )
        self.assertIn("Cannot validate forwardedProps", second.text)


if __name__ == "__main__":
    unittest.main()
