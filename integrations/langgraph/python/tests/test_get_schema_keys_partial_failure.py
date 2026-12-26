"""Tests for ``get_schema_keys`` partial-failure isolation.

The input keys gate the forwardedProps/state filter, so a failure in the
output or config schema introspection must not discard input keys that
already computed — an all-or-nothing fallback would silently drop declared
input keys (e.g. ``retrieval_results``) for the whole run. Only a failure of
the *input* introspection itself may trigger the full fallback.
"""

import unittest

from ag_ui_langgraph.agent import LangGraphAgent


INPUT_SCHEMA = {"properties": {"messages": {}, "retrieval_results": {}}}
OUTPUT_SCHEMA = {"properties": {"messages": {}}}
CONFIG_SCHEMA = {"properties": {"thread_id": {}}}
CONSTANT_KEYS = ["messages", "tools"]


class _Graph:
    """Stub graph; subclasses pick which config-schema API they expose."""

    def __init__(self, *, input_schema=INPUT_SCHEMA, output_schema=OUTPUT_SCHEMA,
                 input_exc=None, output_exc=None):
        self._input_schema = input_schema
        self._output_schema = output_schema
        self._input_exc = input_exc
        self._output_exc = output_exc

    def get_input_jsonschema(self, config):
        if self._input_exc is not None:
            raise self._input_exc
        return self._input_schema

    def get_output_jsonschema(self, config):
        if self._output_exc is not None:
            raise self._output_exc
        return self._output_schema


class _GraphWithConfigApi(_Graph):
    def __init__(self, *, config_schema=CONFIG_SCHEMA, config_exc=None, **kwargs):
        super().__init__(**kwargs)
        self._config_schema = config_schema
        self._config_exc = config_exc

    def get_config_jsonschema(self):
        if self._config_exc is not None:
            raise self._config_exc
        return self._config_schema


class _GraphWithLegacyConfigApi(_Graph):
    def __init__(self, *, config_schema=CONFIG_SCHEMA, config_exc=None, **kwargs):
        super().__init__(**kwargs)
        self._config_schema = config_schema
        self._config_exc = config_exc

    def config_schema(self):
        if self._config_exc is not None:
            raise self._config_exc
        return self._config_schema


def _make_agent(graph):
    agent = LangGraphAgent.__new__(LangGraphAgent)
    agent.graph = graph
    agent.constant_schema_keys = CONSTANT_KEYS
    return agent


class TestGetSchemaKeysPartialFailure(unittest.TestCase):
    def test_output_failure_keeps_input_keys(self):
        """An output-schema failure must not discard computed input keys."""
        graph = _GraphWithConfigApi(output_exc=TypeError("boom"))
        keys = _make_agent(graph).get_schema_keys({})
        self.assertEqual(
            keys["input"], ["messages", "retrieval_results", *CONSTANT_KEYS]
        )
        self.assertEqual(keys["output"], CONSTANT_KEYS)
        self.assertEqual(keys["config"], ["thread_id"])

    def test_config_failure_keeps_input_and_output_keys(self):
        """A config-schema failure must not discard input/output keys."""
        graph = _GraphWithConfigApi(config_exc=KeyError("missing"))
        keys = _make_agent(graph).get_schema_keys({})
        self.assertEqual(
            keys["input"], ["messages", "retrieval_results", *CONSTANT_KEYS]
        )
        self.assertEqual(keys["output"], ["messages", *CONSTANT_KEYS])
        self.assertEqual(keys["config"], [])

    def test_config_failure_via_legacy_api_keeps_keys(self):
        """Same isolation when only the legacy ``config_schema()`` API exists."""
        graph = _GraphWithLegacyConfigApi(config_exc=NotImplementedError("stub"))
        keys = _make_agent(graph).get_schema_keys({})
        self.assertEqual(
            keys["input"], ["messages", "retrieval_results", *CONSTANT_KEYS]
        )
        self.assertEqual(keys["config"], [])

    def test_input_failure_falls_back_fully(self):
        """Only an input-schema failure triggers the full fallback."""
        graph = _GraphWithConfigApi(input_exc=ValueError("cannot generate"))
        keys = _make_agent(graph).get_schema_keys({})
        self.assertEqual(keys, {
            "input": CONSTANT_KEYS,
            "output": CONSTANT_KEYS,
            "config": [],
            "context": [],
            "input_resolved": False,
        })

    def test_all_succeed(self):
        graph = _GraphWithConfigApi()
        keys = _make_agent(graph).get_schema_keys({})
        self.assertEqual(
            keys["input"], ["messages", "retrieval_results", *CONSTANT_KEYS]
        )
        self.assertEqual(keys["output"], ["messages", *CONSTANT_KEYS])
        self.assertEqual(keys["config"], ["thread_id"])
        self.assertEqual(keys["context"], [])

    def test_uncaught_exceptions_propagate(self):
        """Real bugs (RuntimeError etc.) are not silently swallowed."""
        graph = _GraphWithConfigApi(output_exc=RuntimeError("real bug"))
        with self.assertRaises(RuntimeError):
            _make_agent(graph).get_schema_keys({})


if __name__ == "__main__":
    unittest.main()
