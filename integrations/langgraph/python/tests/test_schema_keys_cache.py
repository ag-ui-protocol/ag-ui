"""LangGraphAgent.get_schema_keys() keeps a compiled graph's keys, so an agent cloned per request or
built per run does not regenerate the graph's JSON schemas on every run."""

import unittest
from unittest.mock import MagicMock, patch

from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph
from typing_extensions import TypedDict

from ag_ui_langgraph import LangGraphAgent

CONFIG = {"configurable": {"thread_id": "t1"}}


class _QuestionState(TypedDict):
    messages: list
    tools: list
    question: str


class _TopicState(TypedDict):
    messages: list
    tools: list
    topic: str


def _compiled_graph(state: type = _QuestionState):
    builder = StateGraph(state)
    builder.add_node("answer", lambda state: {})
    builder.add_edge(START, "answer")
    builder.add_edge("answer", END)
    return builder.compile()


class TestSchemaKeysCache(unittest.TestCase):
    def test_a_compiled_graph_is_introspected_once(self):
        graph = _compiled_graph()
        agent = LangGraphAgent(name="test", graph=graph)

        with patch.object(
            CompiledStateGraph,
            "get_input_jsonschema",
            autospec=True,
            side_effect=CompiledStateGraph.get_input_jsonschema,
        ) as input_schema:
            first = agent.get_schema_keys(CONFIG)
            cloned = agent.clone().get_schema_keys(CONFIG)
            rebuilt = LangGraphAgent(name="test", graph=graph).get_schema_keys(CONFIG)

        self.assertEqual(input_schema.call_count, 1)
        self.assertIn("question", first["input"])
        self.assertEqual(cloned, first)
        self.assertEqual(rebuilt, first)

    def test_each_call_gets_its_own_copy(self):
        agent = LangGraphAgent(name="test", graph=_compiled_graph())

        agent.get_schema_keys(CONFIG)["input"].append("changed")

        self.assertNotIn("changed", agent.get_schema_keys(CONFIG)["input"])

    def test_extended_constant_keys_are_kept_apart(self):
        graph = _compiled_graph()
        plain = LangGraphAgent(name="test", graph=graph)
        extended = LangGraphAgent(name="test", graph=graph)
        extended.constant_schema_keys = extended.constant_schema_keys + ["copilotkit"]

        self.assertNotIn("copilotkit", plain.get_schema_keys(CONFIG)["input"])
        self.assertIn("copilotkit", extended.get_schema_keys(CONFIG)["input"])
        self.assertNotIn("copilotkit", plain.get_schema_keys(CONFIG)["input"])

    def test_each_compiled_graph_has_its_own_keys(self):
        question = LangGraphAgent(name="test", graph=_compiled_graph(_QuestionState))
        topic = LangGraphAgent(name="test", graph=_compiled_graph(_TopicState))

        self.assertIn("question", question.get_schema_keys(CONFIG)["input"])
        self.assertIn("topic", topic.get_schema_keys(CONFIG)["input"])
        self.assertNotIn("question", topic.get_schema_keys(CONFIG)["input"])

    def test_a_graph_that_is_not_a_compiled_state_graph_is_introspected_on_every_call(self):
        graph = MagicMock()
        graph.config_specs = []
        graph.get_input_jsonschema.return_value = {"properties": {"foo": {}}}
        graph.get_output_jsonschema.return_value = {"properties": {"bar": {}}}
        agent = LangGraphAgent(name="test", graph=graph)

        agent.get_schema_keys(CONFIG)
        agent.get_schema_keys(CONFIG)

        self.assertEqual(graph.get_input_jsonschema.call_count, 2)


if __name__ == "__main__":
    unittest.main()
