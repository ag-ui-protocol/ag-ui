"""Async-generator return annotations must expose ``aclose()`` to type checkers.

``StrandsAgent.run`` (and the async generators it delegates to) only release
their per-thread concurrency slot once the generator is torn down, not merely
paused at a ``yield``. Callers that subclass ``StrandsAgent`` and wrap
``super().run(...)`` therefore need ``contextlib.aclosing(...)`` or an explicit
``await events.aclose()`` so an early consumer exit tears the inner generator
down in the calling task rather than deferring cleanup to garbage collection.

Annotating an async generator function as ``AsyncIterator[...]`` hides
``aclose()`` from static type checkers such as Pyright (`reportArgumentType` on
``aclosing(super().run(...))``). ``AsyncGenerator[Any, None]`` matches the
runtime object, is a subtype of ``AsyncIterator[Any]`` for existing callers,
and satisfies ``contextlib.aclosing``.
"""

from __future__ import annotations

import ast
import asyncio
import collections.abc
from contextlib import aclosing
from pathlib import Path
from typing import Any, AsyncGenerator, get_args, get_origin, get_type_hints
from unittest.mock import MagicMock, patch

import pytest
from ag_ui.core import EventType, RunAgentInput, UserMessage
from strands import Agent
from strands.agent.state import AgentState
from strands.tools.registry import ToolRegistry

from ag_ui_strands import StrandsAgent, StrandsHarnessAgent
from ag_ui_strands import agent as agent_module
from ag_ui_strands.subagents import SubagentRuns

_PACKAGE_SRC = Path(__file__).resolve().parent.parent / "src" / "ag_ui_strands"


def _has_direct_yield(func_node: ast.AsyncFunctionDef) -> bool:
    """Whether ``func_node`` itself yields (ignoring nested defs/lambdas/classes)."""
    stack: list[ast.AST] = list(func_node.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            return True
        for child in ast.iter_child_nodes(node):
            if not isinstance(
                child,
                (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda),
            ):
                stack.append(child)
    return False


@pytest.mark.parametrize(
    "callable_obj",
    [
        StrandsAgent.run,
        StrandsHarnessAgent.run,
        StrandsAgent._run_raw,
        StrandsAgent._run_orchestrator,
        agent_module._stream_with_model_context,
        agent_module._forward_inner_agent_events,
        SubagentRuns.forward,
    ],
)
def test_async_generator_return_hints_are_async_generator(callable_obj: Any) -> None:
    hints = get_type_hints(callable_obj)
    return_hint = hints["return"]
    assert get_origin(return_hint) is collections.abc.AsyncGenerator
    assert get_args(return_hint) == (Any, type(None))


def test_no_annotated_async_generator_in_package_is_typed_as_async_iterator() -> None:
    """Guard against future async generators annotating ``AsyncIterator``."""
    offenders: list[str] = []
    checked = 0
    for py_file in sorted(_PACKAGE_SRC.rglob("*.py")):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        for node in ast.walk(tree):
            if not isinstance(node, ast.AsyncFunctionDef) or node.returns is None:
                continue
            if not _has_direct_yield(node):
                continue
            checked += 1
            rendered = ast.unparse(node.returns)
            if "AsyncGenerator" not in rendered:
                rel = py_file.relative_to(_PACKAGE_SRC)
                offenders.append(f"{rel}:{node.lineno}:{node.name} -> {rendered}")

    assert checked >= 6
    assert offenders == []


class _ParkedStreamCore:
    """Strands core stub that yields one text delta and waits until closed."""

    def __init__(self, **_kwargs: Any) -> None:
        self.tool_registry = ToolRegistry()
        self.state = AgentState()
        self.messages: list[Any] = []

    async def stream_async(self, _prompt: Any, **_kwargs: Any) -> AsyncGenerator[dict[str, Any], None]:
        yield {"data": "hello"}
        await asyncio.Future()


class _WrappingAgent(StrandsAgent):
    """Subclass mirroring the ``aclosing(super().run(...))`` wrapper pattern."""

    async def run(
        self,
        input_data: RunAgentInput,
        *,
        invocation_state: dict[str, Any] | None = None,
        trusted_guidance: bool = False,
    ) -> AsyncGenerator[Any, None]:
        events = super().run(
            input_data,
            invocation_state=invocation_state,
            trusted_guidance=trusted_guidance,
        )
        async with aclosing(events):
            async for event in events:
                yield event


def _run_input(thread_id: str, run_id: str) -> RunAgentInput:
    return RunAgentInput(
        thread_id=thread_id,
        run_id=run_id,
        state={},
        messages=[UserMessage(id=f"u-{run_id}", content="hi")],
        tools=[],
        context=[],
        forwarded_props={},
    )


@pytest.mark.asyncio
async def test_subclass_wrapping_run_with_aclosing_releases_thread_on_early_exit() -> None:
    model = MagicMock()
    model.stateful = False
    with patch.object(Agent, "__init__", lambda self, **kw: None):
        template = Agent()
        template.model = model
        template.system_prompt = "sys"
        template.state = AgentState()
        template.tool_registry = ToolRegistry()
        template._interrupt_state = MagicMock()

    wrapped = _WrappingAgent(template, name="wrapped")

    with patch("ag_ui_strands.agent.StrandsAgentCore", _ParkedStreamCore):
        first_stream = wrapped.run(_run_input("thread-1", "run-1"))
        async with aclosing(first_stream):
            async for event in first_stream:
                if event.type == EventType.TEXT_MESSAGE_CONTENT:
                    break

        assert "thread-1" not in wrapped._active_runs_by_thread

        second_stream = wrapped.run(_run_input("thread-1", "run-2"))
        async with aclosing(second_stream):
            first_event = await anext(second_stream)
            assert first_event.type == EventType.RUN_STARTED
            second_event = await anext(second_stream)
            assert second_event.type != EventType.RUN_ERROR
