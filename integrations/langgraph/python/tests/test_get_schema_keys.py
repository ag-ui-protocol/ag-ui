"""Tests for LangGraphAgent.get_schema_keys() exception handling.

The catch in get_schema_keys is intentionally narrow: it falls back to the
constant schema keys for exceptions that legitimately indicate the graph does
not expose schema introspection (AttributeError) or returned an unexpected
shape (TypeError/KeyError). Unexpected exceptions must propagate so programmer
errors and infrastructure failures are not silently swallowed.
"""

import unittest
from typing import TypedDict
from unittest.mock import MagicMock

from pydantic import PydanticUserError

from ag_ui_langgraph import LangGraphAgent


class TestGetSchemaKeysFallback(unittest.TestCase):
    """Verify narrowed exception handling in get_schema_keys."""

    def _make_agent(self, graph):
        return LangGraphAgent(name="test", graph=graph)

    def _config(self):
        return {"configurable": {"thread_id": "t1"}}

    def test_attribute_error_falls_back_and_logs_warning(self):
        """AttributeError (graph lacks introspection) -> fallback + warning."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.side_effect = AttributeError("no schema")
        agent = self._make_agent(graph)

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as log_ctx:
            result = agent.get_schema_keys(self._config())

        self.assertEqual(result["input"], agent.constant_schema_keys)
        self.assertEqual(result["output"], agent.constant_schema_keys)
        self.assertEqual(result["config"], [])
        self.assertEqual(result["context"], [])
        joined = "\n".join(log_ctx.output)
        self.assertIn("AttributeError", joined)
        self.assertIn("no schema", joined)

    def test_type_error_on_unexpected_shape_falls_back(self):
        """TypeError from unexpected schema shape -> fallback + warning."""
        graph = MagicMock()
        graph.config_specs = []
        # Return something that breaks `"properties" in input_schema`.
        graph.get_input_jsonschema.return_value = 42
        agent = self._make_agent(graph)

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as log_ctx:
            result = agent.get_schema_keys(self._config())

        self.assertEqual(result["input"], agent.constant_schema_keys)
        self.assertIn("TypeError", "\n".join(log_ctx.output))

    def test_key_error_falls_back(self):
        """KeyError (missing expected key) -> fallback + warning."""
        graph = MagicMock()
        graph.config_specs = []

        def raise_key_error(_config):
            raise KeyError("properties")

        graph.get_input_jsonschema.side_effect = raise_key_error
        agent = self._make_agent(graph)

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as log_ctx:
            result = agent.get_schema_keys(self._config())

        self.assertEqual(result["input"], agent.constant_schema_keys)
        self.assertIn("KeyError", "\n".join(log_ctx.output))

    def test_unexpected_exception_propagates(self):
        """RuntimeError (not a legitimate fallback) must propagate, not be swallowed."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.side_effect = RuntimeError("boom")
        agent = self._make_agent(graph)

        with self.assertRaises(RuntimeError):
            agent.get_schema_keys(self._config())

    def test_value_error_falls_back(self):
        """ValueError (Pydantic v2 raises it via PydanticUserError /
        PydanticSchemaGenerationError when a schema model can't be
        built for runtime-only types) must fall back to defaults, not
        propagate.
        """
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.side_effect = ValueError("bad value")
        agent = self._make_agent(graph)

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as log_ctx:
            result = agent.get_schema_keys(self._config())

        self.assertEqual(result["input"], agent.constant_schema_keys)
        self.assertIn("ValueError", "\n".join(log_ctx.output))

    def test_happy_path_no_warning(self):
        """Well-formed schemas return extracted keys and emit no warning."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"properties": {"foo": {}, "bar": {}}}
        graph.get_output_jsonschema.return_value = {"properties": {"baz": {}}}
        # Production now prefers the non-deprecated get_config_jsonschema().
        graph.get_config_jsonschema.return_value = {"properties": {"cfg": {}}}
        # context_schema is optional; set it to None so the hasattr branch short-circuits.
        graph.context_schema = None
        agent = self._make_agent(graph)

        with self.assertNoLogs("ag_ui_langgraph.agent", level="WARNING"):
            result = agent.get_schema_keys(self._config())

        self.assertEqual(
            result["input"],
            ["foo", "bar", *agent.constant_schema_keys],
        )
        self.assertEqual(
            result["output"],
            ["baz", *agent.constant_schema_keys],
        )
        self.assertEqual(result["config"], ["cfg"])
        self.assertEqual(result["context"], [])

    def test_pydantic_user_error_falls_back(self):
        """PydanticUserError -> fallback + warning, whatever its base class.

        Its base class moves between Pydantic releases (TypeError through 2.12,
        RuntimeError from 2.14), so catching it by name is what keeps a graph
        whose state Pydantic will not render from failing the whole run (#3576).
        """
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.side_effect = PydanticUserError(
            "Please use `typing_extensions.TypedDict`", code="typed-dict-version"
        )
        agent = self._make_agent(graph)

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as log_ctx:
            result = agent.get_schema_keys(self._config())

        self.assertEqual(result["input"], agent.constant_schema_keys)
        self.assertIn("PydanticUserError", "\n".join(log_ctx.output))

    def test_pydantic_user_error_in_context_schema_keeps_other_keys(self):
        """A context_schema that will not render keeps input/output/config."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"properties": {"foo": {}}}
        graph.get_output_jsonschema.return_value = {"properties": {"foo": {}}}
        graph.get_config_jsonschema.return_value = {"properties": {"cfg": {}}}
        graph.get_context_jsonschema.side_effect = PydanticUserError(
            "unrenderable context", code="typed-dict-version"
        )
        agent = self._make_agent(graph)

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING"):
            result = agent.get_schema_keys(self._config())

        self.assertEqual(result["input"], ["foo", *agent.constant_schema_keys])
        self.assertEqual(result["config"], ["cfg"])
        self.assertEqual(result["context"], [])

    def test_fallback_keeps_the_graph_own_state_keys(self):
        """A real graph that cannot render keeps its channels, not just the constants.

        `typing.TypedDict` in the state is what Pydantic refuses on Python < 3.12,
        and the channels the builder recorded are readable without it.
        """
        from langgraph.graph import StateGraph, START

        class Meta(TypedDict):
            name: str

        class State(TypedDict):
            messages: list
            meta: Meta

        builder = StateGraph(State)
        builder.add_node("noop", lambda s: {})
        builder.add_edge(START, "noop")
        graph = builder.compile()

        agent = self._make_agent(graph)
        keys = agent._schema_keys_from_builder("input")

        self.assertIsNotNone(keys)
        self.assertIn("meta", keys)
        self.assertIn("messages", keys)

    def test_fallback_without_a_builder_uses_the_constant_keys(self):
        """A graph with no builder to read still falls back rather than raising."""
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.side_effect = AttributeError("no schema")
        agent = self._make_agent(graph)

        # A MagicMock `builder.schemas` is not a dict, so there is nothing to read.
        self.assertIsNone(agent._schema_keys_from_builder("input"))

        with self.assertLogs("ag_ui_langgraph.agent", level="WARNING"):
            result = agent.get_schema_keys(self._config())
        self.assertEqual(result["input"], agent.constant_schema_keys)


if __name__ == "__main__":
    unittest.main()
