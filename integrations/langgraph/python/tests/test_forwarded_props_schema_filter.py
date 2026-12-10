"""Tests for forwardedProps input-schema filtering (see issue #3525).

``RunAgentInput.state`` is filtered against the graph's input schema before
entering the graph, but ``forwardedProps`` were merged into the stream input
unfiltered, letting a client write any state channel — including internal
flags and tool intermediates the input schema never declares. These tests pin
the same trust boundary for forwardedProps: only input-schema keys plus the
integration's reserved keys survive the filter.
"""

import unittest

from ag_ui_langgraph.utils import (
    RESERVED_FORWARDED_PROPS_KEYS,
    filter_forwarded_props,
)


SCHEMA_KEYS = {"input": ["messages", "tools", "retrieval_results"]}


class TestFilterForwardedProps(unittest.TestCase):
    def test_undeclared_keys_are_dropped(self):
        """Keys outside the input schema (internal flags, tool intermediates)
        must not reach the graph input."""
        forwarded = {
            "internal_flag": True,
            "tool_intermediate": {"x": 1},
            "retrieval_results": ["doc"],
        }
        filtered = filter_forwarded_props(forwarded, SCHEMA_KEYS)
        self.assertEqual(filtered, {"retrieval_results": ["doc"]})

    def test_reserved_keys_survive(self):
        """Keys the integration consumes must survive the filter."""
        forwarded = {
            "node_name": "agent",
            "command": {"resume": {"approved": True}},
            "stream_subgraphs": False,
            "inject_a2_u_i_tool": True,
        }
        filtered = filter_forwarded_props(forwarded, SCHEMA_KEYS)
        self.assertEqual(filtered, forwarded)

    def test_reserved_keys_are_not_dropped_without_schema(self):
        """Even with an empty schema, reserved keys survive."""
        filtered = filter_forwarded_props({"node_name": "agent"}, {})
        self.assertEqual(filtered, {"node_name": "agent"})

    def test_empty_forwarded_props(self):
        self.assertEqual(filter_forwarded_props({}, SCHEMA_KEYS), {})
        self.assertEqual(filter_forwarded_props(None, SCHEMA_KEYS), {})

    def test_schema_keys_missing_input(self):
        """A schema dict without an ``input`` entry still keeps reserved keys."""
        forwarded = {"node_name": "agent", "sneaky": 1}
        filtered = filter_forwarded_props(forwarded, {})
        self.assertEqual(filtered, {"node_name": "agent"})

    def test_reserved_keys_constant(self):
        """Pin the reserved-key set so accidental removals are caught."""
        self.assertEqual(
            RESERVED_FORWARDED_PROPS_KEYS,
            {"node_name", "command", "stream_subgraphs", "inject_a2_u_i_tool"},
        )


if __name__ == "__main__":
    unittest.main()
