"""A thread nobody has run for a while is let go, and comes back from its history.

Each thread's agent is kept between runs, so without a timeout a process holds
every thread it has ever served. ``thread_idle_timeout`` is checked when a run
starts, so a timeout of zero lets every other finished thread go on each run.
"""

from __future__ import annotations

import asyncio

import pytest
from ag_ui.core import AssistantMessage, EventType, Tool, ToolMessage, UserMessage
from strands import Agent

from ag_ui_strands.agent import StrandsAgent
from ag_ui_strands.config import StrandsAgentConfig, ToolBehavior
from ag_ui_strands.frontend_tool_interrupt import index_frontend_tool_interrupts
from tests.scripted_model import (
    ScriptedModel,
    collect,
    has_tool_result,
    last_tool_result_text,
    run_input,
)


def _adapter(script, timeout) -> tuple[StrandsAgent, ScriptedModel]:
    model = ScriptedModel(script)
    template = Agent(model=model, callback_handler=None)
    config = StrandsAgentConfig(thread_idle_timeout=timeout)
    return StrandsAgent(agent=template, name="a", config=config), model


@pytest.mark.asyncio
async def test_without_a_timeout_every_thread_is_kept():
    adapter, _ = _adapter(lambda *_: "hello", None)
    await collect(adapter, run_input(thread_id="one"))
    await collect(adapter, run_input(thread_id="two"))
    assert set(adapter._agents_by_thread) == {"one", "two"}


@pytest.mark.asyncio
async def test_an_idle_thread_is_let_go_and_shut_down_when_another_run_starts():
    adapter, _ = _adapter(lambda *_: "hello", 0)
    await collect(adapter, run_input(thread_id="one"))
    closed = []
    # Newer SDKs have an async shutdown, which is the one used where it exists.
    agent = adapter._agents_by_thread["one"]
    if callable(getattr(agent, "shutdown_async", None)):

        async def shutdown_async():
            closed.append("one")

        agent.shutdown_async = shutdown_async
    else:
        agent.shutdown = lambda: closed.append("one")

    await collect(adapter, run_input(thread_id="two"))

    assert set(adapter._agents_by_thread) == {"two"}
    assert closed == ["one"]
    # Nothing else of the thread stays behind either.
    for kept in (
        adapter._proxy_tool_names_by_thread,
        adapter._pending_interrupts_by_thread,
        adapter._last_resume_fingerprint,
        adapter._frontend_wait_bridge_by_thread,
        adapter._thread_last_run_ended,
    ):
        assert "one" not in kept


@pytest.mark.asyncio
async def test_a_thread_is_kept_until_it_has_been_idle_that_long():
    adapter, _ = _adapter(lambda *_: "hello", 3600)
    await collect(adapter, run_input(thread_id="one"))
    await collect(adapter, run_input(thread_id="two"))
    assert set(adapter._agents_by_thread) == {"one", "two"}


@pytest.mark.asyncio
async def test_a_thread_with_a_run_in_progress_is_never_let_go():
    adapter, _ = _adapter(lambda *_: "hello", 0)
    await collect(adapter, run_input(thread_id="one"))
    running = adapter.run(run_input(thread_id="one", run_id="r2"))
    # Far enough in for the thread's run to hold its agent.
    async for event in running:
        if event.type == EventType.TEXT_MESSAGE_START:
            break
    agent = adapter._agents_by_thread["one"]

    await collect(adapter, run_input(thread_id="two"))

    assert adapter._agents_by_thread["one"] is agent
    await running.aclose()


@pytest.mark.asyncio
async def test_a_thread_that_was_let_go_carries_on_from_the_clients_history():
    def script(_model, messages):
        said = " ".join(
            block.get("text", "") for message in messages for block in message["content"]
        )
        return "the word was otter" if "otter" in said else "no idea"

    adapter, _ = _adapter(script, 0)
    await collect(adapter, run_input(thread_id="one", messages=[UserMessage(id="u1", content="the word is otter")]))
    await collect(adapter, run_input(thread_id="two"))
    assert "one" not in adapter._agents_by_thread

    events = await collect(
        adapter,
        run_input(
            thread_id="one",
            run_id="r2",
            messages=[
                UserMessage(id="u1", content="the word is otter"),
                AssistantMessage(id="a1", content="the word was otter"),
                UserMessage(id="u2", content="what was the word?"),
            ],
        ),
    )
    text = "".join(e.delta for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT)
    assert text == "the word was otter"


@pytest.mark.asyncio
async def test_a_thread_waiting_on_a_frontend_tools_result_is_kept():
    """A frontend tool set to wait does so on the agent's own checkpoint, with
    no AG-UI interrupt published for it. Let go, the result the client sends
    would reach an agent that never asked."""
    card = Tool(name="show_card", description="Show a card", parameters={"type": "object"})

    def script(_model, messages):
        if has_tool_result(messages):
            return "the client said: " + last_tool_result_text(messages)
        said = " ".join(
            block.get("text", "") for message in messages for block in message["content"]
        )
        return ("show_card", {"title": "hello"}) if "card" in said else "hello"

    adapter, _ = _adapter(script, 0)
    adapter.config.tool_behaviors = {
        "show_card": ToolBehavior(continue_after_frontend_call=False)
    }
    asked = [UserMessage(id="u1", content="show a card")]
    waiting = await collect(adapter, run_input(tools=[card], messages=asked))
    assert waiting[-1].outcome.type != "interrupt"
    assert not adapter._pending_interrupts_by_thread.get("t1")
    agent = adapter._agents_by_thread["t1"]
    assert index_frontend_tool_interrupts(agent)

    await collect(adapter, run_input(thread_id="other"))
    assert adapter._agents_by_thread["t1"] is agent

    snapshot = [e for e in waiting if e.type == EventType.MESSAGES_SNAPSHOT][-1].messages
    (call,) = snapshot[-1].tool_calls
    answered = await collect(
        adapter,
        run_input(
            run_id="r2",
            tools=[card],
            messages=[*snapshot, ToolMessage(id="tm1", tool_call_id=call.id, content="card-shown-7")],
        ),
    )
    text = "".join(e.delta for e in answered if e.type == EventType.TEXT_MESSAGE_CONTENT)
    assert "card-shown-7" in text

    # Answered, it is let go like any other thread.
    await collect(adapter, run_input(thread_id="other", run_id="o2"))
    assert "t1" not in adapter._agents_by_thread


@pytest.mark.asyncio
async def test_a_cancelled_run_does_not_leave_idle_agents_open():
    """The run that lets idle threads go may be cancelled while the first of
    them is still closing. The rest are closed all the same."""
    adapter, _ = _adapter(lambda *_: "hello", 3600)
    await collect(adapter, run_input(thread_id="one"))
    await collect(adapter, run_input(thread_id="two"))
    # Both kept so far; from here the next run lets both go.
    adapter.config.thread_idle_timeout = 0
    closed: list[str] = []
    first_is_closing = asyncio.Event()
    let_it_close = asyncio.Event()

    def closes_as(name):
        async def shutdown_async():
            first_is_closing.set()
            await let_it_close.wait()
            closed.append(name)

        return shutdown_async

    for name in ("one", "two"):
        adapter._agents_by_thread[name].shutdown_async = closes_as(name)

    run = asyncio.ensure_future(collect(adapter, run_input(thread_id="three")))
    await first_is_closing.wait()
    run.cancel()
    with pytest.raises(asyncio.CancelledError):
        await run

    let_it_close.set()
    await asyncio.gather(*adapter._closing_agents)
    assert sorted(closed) == ["one", "two"]
    # The cancelled run gave its slot back.
    assert not adapter._active_runs_by_thread


def test_a_negative_timeout_is_refused():
    with pytest.raises(ValueError, match="thread_idle_timeout"):
        StrandsAgentConfig(thread_idle_timeout=-1)


def test_the_timeout_is_keyword_only_so_earlier_positions_keep_their_meaning():
    from dataclasses import fields

    (field,) = [f for f in fields(StrandsAgentConfig) if f.name == "thread_idle_timeout"]
    assert field.kw_only
    assert StrandsAgentConfig(thread_idle_timeout=5).thread_idle_timeout == 5


def test_idle_eviction_is_refused_on_a_map_the_caller_handed_in():
    template = Agent(model=ScriptedModel(lambda *_: "hello"), callback_handler=None)
    with pytest.raises(ValueError, match="agents_by_thread"):
        StrandsAgent(
            agent=template,
            name="a",
            config=StrandsAgentConfig(thread_idle_timeout=60),
            agents_by_thread={},
        )
