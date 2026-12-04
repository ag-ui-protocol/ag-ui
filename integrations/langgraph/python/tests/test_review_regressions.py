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
from unittest.mock import MagicMock

from ag_ui_langgraph import LangGraphAgent
from ag_ui_langgraph.utils import (
    filter_forwarded_props,
    validate_forwarded_props_for_unresolved_schema,
)


CONSTANT_KEYS = ["messages", "tools"]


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


if __name__ == "__main__":
    unittest.main()
