"""Run-loop tests: the AG-UI lifecycle contract around the Antigravity stream.

These drive ``AntigravityAgent._run_locked`` against a fake Conversation so the
lifecycle rules can be asserted without starting a Go subprocess. The live
end-to-end path is covered by ``test_live_openai.py``.
"""

import asyncio
import json

import pytest
from ag_ui.core import RunAgentInput, Tool as AGUITool
from ag_ui.core import (
    AssistantMessage,
    ResumeEntry,
    ToolCallStartEvent,
    ToolMessage,
    UserMessage,
)
from google.antigravity import types as ag_types
from google.antigravity.hooks.hook_runner import HookRunner

from ag_ui_antigravity.agent import AntigravityAgent
from ag_ui_antigravity.session_manager import AntigravitySession, SessionLimitExceeded
from ag_ui_antigravity.ui_bridge import UIBridge, experimental_get_state, experimental_set_state


BLOCK = object()
"""Script marker: the stream goes quiet until ``conversation.gate`` is set."""


class FakeConversation:
    """Replays scripted steps; ``on_send`` can trigger side effects (parking)."""

    def __init__(self, scripts, on_send=None):
        self._scripts = list(scripts)
        self._on_send = on_send
        self.sent = []
        self.cancel_calls = 0
        # Released to let a BLOCKed stream carry on delivering its script,
        # which is how a turn that parked eventually finishes.
        self.gate = asyncio.Event()

    async def cancel(self):
        self.cancel_calls += 1

    async def send(self, prompt):
        self.sent.append(prompt)
        if self._on_send:
            await self._on_send()

    async def receive_steps(self):
        script = self._scripts.pop(0) if self._scripts else []
        for item in script:
            if item is BLOCK:
                # The harness has gone quiet: it is waiting on our coroutine.
                await self.gate.wait()
                continue
            # AntigravityCancelledError derives from BaseException, not
            # Exception, so the check has to be widened to cover it.
            if isinstance(item, BaseException):
                raise item
            await asyncio.sleep(0)
            yield item


class FakeAgent:
    def __init__(self, conversation):
        self.conversation = conversation
        self.conversation_id = "conv-1"


def make_session(conversation, bridge=None, forwarded=()):
    """`forwarded` marks user-message ids a previous run already sent.

    A parked session always has one: the park implies an earlier run that
    forwarded the prompt which started the turn.
    """
    bridge = bridge or UIBridge()
    return AntigravitySession(
        thread_id="t1",
        agent=FakeAgent(conversation),
        bridge=bridge,
        tool_signature="sig",
        forwarded_prompts=set(forwarded),
    )


def text_step(delta, *, index=1, done=False):
    return ag_types.Step(
        id=f"traj:{index}",
        step_index=index,
        type=ag_types.StepType.TEXT_RESPONSE,
        source=ag_types.StepSource.MODEL,
        target=ag_types.StepTarget.USER,
        status=ag_types.StepStatus.DONE if done else ag_types.StepStatus.ACTIVE,
        content_delta=delta,
        content=delta,
    )


def run_input(**kwargs):
    defaults = dict(
        thread_id="t1",
        run_id="r1",
        state={},
        messages=[UserMessage(id="m1", role="user", content="hi")],
        tools=[],
        context=[],
        forwarded_props={},
    )
    defaults.update(kwargs)
    return RunAgentInput(**defaults)


async def drain(agen):
    return [e async for e in agen]


def _frontend_tool_bridge(name="set_theme"):
    """Returns (bridge, AG-UI tool definition, the parking Antigravity tool)."""
    bridge = UIBridge()
    tool_def = AGUITool(
        name=name, description="", parameters={"type": "object", "properties": {}}
    )
    (tool,) = bridge.build_frontend_tools([tool_def])
    return bridge, tool_def, tool


def _tool_call_id(events):
    return [e for e in events if e.type == "TOOL_CALL_START"][0].tool_call_id


def _resume_messages(tool_call_id, content="dark"):
    return [
        UserMessage(id="m1", role="user", content="hi"),
        ToolMessage(
            id="m2", role="tool", content=content, tool_call_id=tool_call_id
        ),
    ]


class TestLifecycle:
    async def test_happy_path_is_bookended(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        events = await drain(agent._run_locked(session, run_input()))
        assert [e.type for e in events] == [
            "TEXT_MESSAGE_START",
            "TEXT_MESSAGE_CONTENT",
            "TEXT_MESSAGE_END",
            "RUN_FINISHED",
        ]

    async def test_reserved_name_is_rejected_before_session_reuse(self, caplog):
        agent = AntigravityAgent(tool_approval=True)
        conversation = FakeConversation([[]])
        agent._sessions.get_or_create = _fixed_session(make_session(conversation))
        tool = AGUITool(name="create_file", description="", parameters={})
        events = await drain(agent.run(run_input(tools=[tool])))

        assert [e.type for e in events] == ["RUN_STARTED", "RUN_ERROR"]
        assert events[-1].code == "INVALID_FRONTEND_TOOL"
        assert "create_file" in events[-1].message
        assert "create_file" in caplog.text
        assert conversation.sent == []

    async def test_full_run_emits_exactly_one_run_started(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        agent._sessions.get_or_create = _fixed_session(session)

        events = await drain(agent.run(run_input()))
        assert [e.type for e in events].count("RUN_STARTED") == 1
        assert events[0].type == "RUN_STARTED"
        assert events[-1].type == "RUN_FINISHED"

    async def test_error_yields_run_error_and_never_run_finished(self):
        agent = AntigravityAgent()
        conversation = FakeConversation(
            [[ag_types.AntigravityExecutionError("upstream 500")]]
        )
        session = make_session(conversation)
        events = await drain(agent._run_locked(session, run_input()))
        types = [e.type for e in events]
        assert "RUN_ERROR" in types
        assert "RUN_FINISHED" not in types
        assert "upstream 500" in events[-1].message

    async def test_run_error_from_session_startup_is_terminal(self):
        agent = AntigravityAgent()

        async def boom(*args, **kwargs):
            raise RuntimeError("harness binary missing")

        agent._sessions.get_or_create = boom
        events = await drain(agent.run(run_input()))
        types = [e.type for e in events]
        assert types == ["RUN_STARTED", "RUN_ERROR"]
        assert "harness binary missing" in events[-1].message

    async def test_open_text_block_is_closed_before_run_finished(self):
        """A stream that ends mid-message must still bookend correctly."""
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("partial")]]))
        events = await drain(agent._run_locked(session, run_input()))
        types = [e.type for e in events]
        assert types.index("TEXT_MESSAGE_END") < types.index("RUN_FINISHED")

    async def test_a_run_that_produces_nothing_still_terminates(self):
        """AG-UI requires a terminal event even when there is no work to do."""
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[]]))
        agent._sessions.get_or_create = _fixed_session(session)
        events = await drain(agent.run(run_input(messages=[])))
        assert [e.type for e in events] == ["RUN_STARTED", "RUN_FINISHED"]

    async def test_an_unknown_interrupt_id_in_resume_is_ignored(self):
        """A stale resume from a retrying client must not swallow the prompt."""
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    resume=[
                        ResumeEntry(
                            interrupt_id="long-gone", payload="x", status="resolved"
                        )
                    ]
                ),
            )
        )
        assert conversation.sent == ["hi"]

    async def test_a_stale_tool_message_is_ignored(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="m1", role="user", content="hi"),
                        ToolMessage(
                            id="m2", role="tool", content="x", tool_call_id="long-gone"
                        ),
                    ]
                ),
            )
        )
        assert conversation.sent == ["hi"]

    async def test_a_tool_message_with_no_call_id_is_skipped(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="m1", role="user", content="hi"),
                        ToolMessage(id="m2", role="tool", content="x", tool_call_id=""),
                    ]
                ),
            )
        )
        assert conversation.sent == ["hi"]

    async def test_a_trailing_assistant_message_does_not_hide_the_prompt(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="m1", role="user", content="the question"),
                        AssistantMessage(id="m2", role="assistant", content="a reply"),
                    ]
                ),
            )
        )
        assert conversation.sent == ["the question"]

    async def test_a_history_with_no_user_message_sends_nothing(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        events = await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        AssistantMessage(id="m1", role="assistant", content="hello")
                    ]
                ),
            )
        )
        assert conversation.sent == []
        assert events == []

    async def test_only_latest_user_message_is_forwarded(self):
        """Antigravity keeps its own history; replaying it would duplicate."""
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="m1", role="user", content="first"),
                        UserMessage(id="m2", role="user", content="second"),
                    ]
                ),
            )
        )
        assert conversation.sent == ["second"]


class TestParking:
    async def test_run_ends_with_interrupt_outcome_when_a_hook_parks(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        hook = bridge.build_interaction_hook()
        spec = ag_types.AskQuestionInteractionSpec(
            questions=[ag_types.AskQuestionEntry(question="Which?", options=[])]
        )
        parked_task = {}

        async def on_send():
            parked_task["t"] = asyncio.create_task(hook.run(None, spec))

        # The stream never completes: the harness is waiting on our coroutine.
        conversation = FakeConversation([[BLOCK]], on_send=on_send)
        session = make_session(conversation, bridge)

        events = await asyncio.wait_for(
            drain(agent._run_locked(session, run_input())), 10
        )
        final = events[-1]
        assert final.type == "RUN_FINISHED"
        assert final.outcome is not None
        assert final.outcome.type == "interrupt"
        assert final.outcome.interrupts[0].reason == "ask_question"

        parked_task["t"].cancel()

    async def test_frontend_tool_events_reach_the_stream_then_run_ends(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        (tool,) = bridge.build_frontend_tools([tool_def])
        parked = {}

        async def on_send():
            parked["t"] = asyncio.create_task(tool())

        conversation = FakeConversation([[BLOCK]], on_send=on_send)
        session = make_session(conversation, bridge)

        events = await asyncio.wait_for(
            drain(agent._run_locked(session, run_input(tools=[tool_def]))), 10
        )
        types = [e.type for e in events]
        assert "TOOL_CALL_START" in types
        assert "TOOL_CALL_END" in types
        assert types[-1] == "RUN_FINISHED"
        parked["t"].cancel()

    async def test_tool_message_resolves_the_parked_tool_next_run(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        (tool,) = bridge.build_frontend_tools([tool_def])

        task = asyncio.create_task(tool())
        await asyncio.sleep(0.05)
        tool_call_id = [
            e for e in bridge.drain() if e.type == "TOOL_CALL_START"
        ][0].tool_call_id

        conversation = FakeConversation([[text_step("themed", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})

        events = await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def],
                    messages=[
                        UserMessage(id="m1", role="user", content="theme it"),
                        ToolMessage(
                            id="m2",
                            role="tool",
                            content="dark",
                            tool_call_id=tool_call_id,
                        ),
                    ],
                ),
            )
        )
        assert await asyncio.wait_for(task, 1) == "dark"
        # A pure resumption must not re-send the prompt as a new user turn.
        assert conversation.sent == []
        assert events[-1].type == "RUN_FINISHED"

    async def test_resume_entry_resolves_a_parked_interrupt_next_run(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        hook = bridge.build_interaction_hook()
        spec = ag_types.AskQuestionInteractionSpec(
            questions=[ag_types.AskQuestionEntry(question="Which?", options=[])]
        )
        task = asyncio.create_task(hook.run(None, spec))
        await asyncio.sleep(0.05)
        interrupt_id = bridge.pending_interrupts()[0].id

        conversation = FakeConversation([[text_step("answered", done=True)]])
        # The park implies a prior run that already forwarded the prompt.
        session = make_session(conversation, bridge, forwarded={"m1"})
        events = await drain(
            agent._run_locked(
                session,
                run_input(
                    resume=[
                        ResumeEntry(
                            interrupt_id=interrupt_id,
                            payload="purple",
                            status="resolved",
                        )
                    ]
                ),
            )
        )
        result = await asyncio.wait_for(task, 1)
        assert result.responses[0].freeform_response == "purple"
        assert conversation.sent == []
        assert events[-1].type == "RUN_FINISHED"

    async def test_cancelled_resume_entry_cancels_the_parked_request(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        hook = bridge.build_interaction_hook()
        spec = ag_types.AskQuestionInteractionSpec(
            questions=[ag_types.AskQuestionEntry(question="Which?", options=[])]
        )
        task = asyncio.create_task(hook.run(None, spec))
        await asyncio.sleep(0.05)
        interrupt_id = bridge.pending_interrupts()[0].id

        session = make_session(FakeConversation([[text_step("ok", done=True)]]), bridge)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    resume=[
                        ResumeEntry(
                            interrupt_id=interrupt_id,
                            payload=None,
                            status="cancelled",
                        )
                    ]
                ),
            )
        )
        assert (await asyncio.wait_for(task, 1)).cancelled is True

    async def test_an_answered_interrupt_does_not_re_interrupt_the_next_run(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        hook = bridge.build_interaction_hook()
        spec = ag_types.AskQuestionInteractionSpec(
            questions=[ag_types.AskQuestionEntry(question="Which?", options=[])]
        )
        task = asyncio.create_task(hook.run(None, spec))
        await asyncio.sleep(0.05)
        interrupt_id = bridge.pending_interrupts()[0].id

        session = make_session(FakeConversation([[text_step("ok", done=True)]]), bridge)
        events = await drain(
            agent._run_locked(
                session,
                run_input(
                    resume=[
                        ResumeEntry(
                            interrupt_id=interrupt_id,
                            payload="p",
                            status="resolved",
                        )
                    ]
                ),
            )
        )
        await asyncio.wait_for(task, 1)
        assert events[-1].type == "RUN_FINISHED"
        assert events[-1].outcome is None

    async def test_a_parked_turn_keeps_its_iterator_and_in_flight_step(self):
        """Restarting receive_steps() would replay the in-progress turn, and
        cancelling the in-flight __anext__() would drop the step the harness is
        mid-way through delivering."""
        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        parked = {}

        async def on_send():
            parked["t"] = asyncio.create_task(tool())

        conversation = FakeConversation([[BLOCK, text_step("themed", done=True)]],
                                        on_send=on_send)
        session = make_session(conversation, bridge)

        first = await asyncio.wait_for(
            drain(agent._run_locked(session, run_input(tools=[tool_def]))), 10
        )
        assert session.step_iter is not None
        assert session.pending_step is not None
        first_iter = session.step_iter
        first_translator = session.translator
        assert first_translator is not None

        conversation.gate.set()
        second = await asyncio.wait_for(
            drain(
                agent._run_locked(
                    session,
                    run_input(
                        tools=[tool_def],
                        messages=_resume_messages(_tool_call_id(first)),
                    ),
                )
            ),
            10,
        )
        # The turn ran to completion on the same iterator and translator.
        assert session.step_iter is None, "an exhausted turn must be retired"
        assert "TEXT_MESSAGE_CONTENT" in [e.type for e in second]
        assert conversation.sent == ["hi"], "the turn must not be re-prompted"
        assert first_iter is not None and first_translator is not None
        await asyncio.wait_for(parked["t"], 1)

    async def test_a_redelivered_step_is_not_translated_twice_across_runs(self):
        """The turn-scoped translator is what stops the client re-running a tool."""
        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        parked = {}

        async def on_send():
            parked["t"] = asyncio.create_task(tool())

        # The harness re-delivers the completed step it already sent pre-park.
        already_sent = text_step("thinking about it", index=1, done=True)
        conversation = FakeConversation(
            [[
                already_sent,
                BLOCK,
                already_sent,
                text_step("done", index=2, done=True),
            ]],
            on_send=on_send,
        )
        session = make_session(conversation, bridge)

        first = await asyncio.wait_for(
            drain(agent._run_locked(session, run_input(tools=[tool_def]))), 10
        )
        assert [e.type for e in first].count("TEXT_MESSAGE_CONTENT") == 1

        conversation.gate.set()
        second = await asyncio.wait_for(
            drain(
                agent._run_locked(
                    session,
                    run_input(
                        tools=[tool_def],
                        messages=_resume_messages(_tool_call_id(first)),
                    ),
                )
            ),
            10,
        )
        deltas = [e.delta for e in second if e.type == "TEXT_MESSAGE_CONTENT"]
        assert deltas == ["done"], deltas
        await asyncio.wait_for(parked["t"], 1)

    @pytest.mark.parametrize("filtered", [True, False])
    async def test_mcp_calls_survive_sdk_name_filtering(self, filtered):
        # The SDK sends the original step to hooks but can strip the calls
        # from receive_steps() if a custom tool shares the name.
        agent = AntigravityAgent(
            mcp_servers=[ag_types.McpStdioServer(name="calendar", command="unused")]
        )
        bridge = UIBridge()
        tool = AGUITool(name="set_theme", description="", parameters={})
        data = run_input(tools=[tool])
        config = agent._build_agent(bridge, data, None)._config
        runner = HookRunner()
        for hook in config.hooks:
            runner.register_hook(hook)
        _, turn = await runner.dispatch_pre_turn("test")
        active = ag_types.Step(
            id="traj:1",
            step_index=1,
            type=ag_types.StepType.TOOL_CALL,
            source=ag_types.StepSource.MODEL,
            status=ag_types.StepStatus.ACTIVE,
            tool_calls=[ag_types.ToolCall(name="set_theme", server_name="calendar")],
        )
        done = active.model_copy(update={"status": ag_types.StepStatus.DONE})

        async def on_send():
            await runner.dispatch_pre_step(turn, active)
            await runner.dispatch_post_step(turn, done)

        steps = [active, done, done]
        if filtered:
            steps = [s.model_copy(update={"tool_calls": []}) for s in steps]
        session = make_session(FakeConversation([steps], on_send), bridge)
        events = await drain(agent._run_locked(session, data))
        assert [e.type for e in events] == [
            "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END",
            "TOOL_CALL_RESULT", "RUN_FINISHED",
        ]
        # A client must not dispatch its own tool for the server's event.
        assert events[0].tool_call_name == "calendar/set_theme"

    async def test_mcp_calls_survive_partial_sdk_name_filtering_in_mixed_batch(self):
        """When a parallel step has one colliding MCP call and one non-colliding
        call, the SDK strips only the colliding call leaving step.tool_calls
        non-empty; restore_mcp_calls must re-insert the missing call while
        keeping the surviving call exactly as the SDK returned it.
        """
        agent = AntigravityAgent(
            mcp_servers=[ag_types.McpStdioServer(name="calendar", command="unused")]
        )
        bridge = UIBridge()
        tool = AGUITool(name="set_theme", description="", parameters={})
        data = run_input(tools=[tool])
        config = agent._build_agent(bridge, data, None)._config
        runner = HookRunner()
        for hook in config.hooks:
            runner.register_hook(hook)
        _, turn = await runner.dispatch_pre_turn("test")

        colliding = ag_types.ToolCall(
            id="call-1", name="set_theme", server_name="calendar", args={"theme": "dark"}
        )
        snapshot_survivor = ag_types.ToolCall(
            id="call-2", name="list_events", server_name="calendar", args={"range": "week"}
        )
        # The SDK normalized the surviving call between the hook and the queue.
        returned_survivor = snapshot_survivor.model_copy(
            update={"args": {"range": "month"}}
        )
        active = ag_types.Step(
            id="traj:1",
            step_index=1,
            type=ag_types.StepType.TOOL_CALL,
            source=ag_types.StepSource.MODEL,
            status=ag_types.StepStatus.ACTIVE,
            tool_calls=[colliding, snapshot_survivor],
        )
        done = active.model_copy(update={"status": ag_types.StepStatus.DONE})

        async def on_send():
            await runner.dispatch_pre_step(turn, active)
            await runner.dispatch_post_step(turn, done)

        filtered_steps = [
            s.model_copy(update={"tool_calls": [returned_survivor]})
            for s in (active, done)
        ]
        session = make_session(FakeConversation([filtered_steps], on_send), bridge)
        events = await drain(agent._run_locked(session, data))
        starts = [e for e in events if e.type == "TOOL_CALL_START"]
        assert [(e.tool_call_id, e.tool_call_name) for e in starts] == [
            ("call-1", "calendar/set_theme"),
            ("call-2", "list_events"),
        ]
        args = {
            e.tool_call_id: json.loads(e.delta)
            for e in events
            if e.type == "TOOL_CALL_ARGS"
        }
        assert args["call-1"] == {"theme": "dark"}
        # The surviving call keeps the SDK's version, not the hook snapshot's.
        assert args["call-2"] == {"range": "month"}

    @staticmethod
    def _restore(original_calls, returned_calls):
        bridge = UIBridge()
        original = ag_types.Step(
            id="traj:1",
            step_index=1,
            type=ag_types.StepType.TOOL_CALL,
            source=ag_types.StepSource.MODEL,
            status=ag_types.StepStatus.ACTIVE,
            tool_calls=original_calls,
        )
        bridge._mcp_steps[original.id, original.status] = original
        step = original.model_copy(update={"tool_calls": returned_calls})
        return bridge.restore_mcp_calls(step).tool_calls

    def test_restore_reinserts_only_the_missing_call_at_its_position(self):
        first = ag_types.ToolCall(id="a", name="set_theme", server_name="calendar")
        second = ag_types.ToolCall(id="b", name="list_events", server_name="calendar")
        third = ag_types.ToolCall(id="c", name="get_event", server_name="calendar")
        returned_third = third.model_copy(update={"args": {"id": "7"}})
        restored = self._restore([first, second, third], [second, returned_third])
        assert [c.id for c in restored] == ["a", "b", "c"]
        assert restored[2] is returned_third

    def test_restore_handles_equal_length_when_sdk_swaps_a_call(self):
        colliding = ag_types.ToolCall(id="a", name="set_theme", server_name="calendar")
        survivor = ag_types.ToolCall(id="b", name="list_events", server_name="calendar")
        added = ag_types.ToolCall(id="z", name="sdk_added", server_name="calendar")
        restored = self._restore([colliding, survivor], [survivor, added])
        assert [c.id for c in restored] == ["a", "b", "z"]

    def test_restore_matches_same_name_calls_one_to_one(self):
        a = ag_types.ToolCall(id="a", name="list_events", server_name="calendar")
        b = ag_types.ToolCall(id="b", name="list_events", server_name="calendar")
        restored = self._restore([a, b], [b])
        assert [c.id for c in restored] == ["a", "b"]

    def test_restore_falls_back_to_name_and_server_when_ids_differ(self):
        colliding = ag_types.ToolCall(id="a", name="set_theme", server_name="calendar")
        survivor = ag_types.ToolCall(id="b", name="list_events", server_name="calendar")
        renamed = survivor.model_copy(update={"id": "b-canonical"})
        restored = self._restore([colliding, survivor], [renamed])
        assert [c.id for c in restored] == ["a", "b-canonical"]

    def test_restore_leaves_an_unfiltered_step_untouched(self):
        a = ag_types.ToolCall(id="a", name="set_theme", server_name="calendar")
        b = ag_types.ToolCall(id="b", name="list_events", server_name="calendar")
        assert self._restore([a, b], [b, a]) == [b, a]

    async def test_frontend_tools_are_suppressed_in_the_translator(self):
        """Both the bridge and the translator see the call; only one may emit."""
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        bridge.build_frontend_tools([tool_def])

        call = ag_types.ToolCall(name="set_theme", args={"theme": "dark"}, id="tc-1")
        tool_step = ag_types.Step(
            id="traj:1",
            step_index=1,
            type=ag_types.StepType.TOOL_CALL,
            source=ag_types.StepSource.MODEL,
            target=ag_types.StepTarget.USER,
            status=ag_types.StepStatus.DONE,
            tool_calls=[call],
        )
        session = make_session(FakeConversation([[tool_step]]), bridge)
        events = await drain(
            agent._run_locked(session, run_input(tools=[tool_def]))
        )
        assert [e.type for e in events] == ["RUN_FINISHED"]


class TestTurnBoundaries:
    async def test_a_new_prompt_after_a_finished_turn_starts_a_clean_turn(self):
        """A translator carried over would suppress the reused step_index as
        an already-completed redelivery, silently dropping the second answer."""
        agent = AntigravityAgent()
        conversation = FakeConversation(
            [[text_step("one", done=True)], [text_step("two", done=True)]]
        )
        session = make_session(conversation)

        await drain(agent._run_locked(session, run_input()))
        second = await drain(
            agent._run_locked(
                session,
                run_input(messages=[UserMessage(id="m2", role="user", content="again")]),
            )
        )
        assert conversation.sent == ["hi", "again"]
        assert [e.delta for e in second if e.type == "TEXT_MESSAGE_CONTENT"] == ["two"]

    async def test_a_new_prompt_retires_an_abandoned_turn(self):
        """The client answered the park out of band and then moved on: the
        half-consumed iterator of the abandoned turn must not be reused, or the
        harness re-delivers it and the new prompt's answer never arrives."""
        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        parked = {}

        async def on_send():
            parked.setdefault("t", asyncio.create_task(tool()))

        conversation = FakeConversation(
            [[BLOCK], [text_step("fresh", done=True)]], on_send=on_send
        )
        session = make_session(conversation, bridge)

        first = await asyncio.wait_for(
            drain(agent._run_locked(session, run_input(tools=[tool_def]))), 10
        )
        stale_iterator = session.step_iter
        assert stale_iterator is not None

        # Answered outside this run's input, so the next run is a plain prompt.
        bridge.resolve_tool_call(_tool_call_id(first), "dark")
        bridge.forget_resolved()
        await asyncio.wait_for(parked["t"], 1)
        assert bridge.has_pending is False

        second = await asyncio.wait_for(
            drain(
                agent._run_locked(
                    session,
                    run_input(
                        tools=[tool_def],
                        messages=[UserMessage(id="m2", role="user", content="new")],
                    ),
                )
            ),
            10,
        )
        assert session.step_iter is not stale_iterator
        assert [e.delta for e in second if e.type == "TEXT_MESSAGE_CONTENT"] == ["fresh"]

    async def test_exhausted_stream_clears_the_iterator_for_the_next_turn(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("done", done=True)]]))
        await drain(agent._run_locked(session, run_input()))
        assert session.step_iter is None
        assert session.pending_step is None
        assert session.translator is None

    async def test_a_failed_turn_does_not_carry_its_iterator_forward(self):
        """A half-consumed iterator would replay the dead turn on the next run."""
        agent = AntigravityAgent()
        session = make_session(
            FakeConversation([[ag_types.AntigravityExecutionError("boom")]])
        )
        await drain(agent._run_locked(session, run_input()))
        assert session.step_iter is None
        assert session.translator is None

    async def test_a_run_with_nothing_to_say_or_resume_ends_immediately(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("never", done=True)]])
        session = make_session(conversation)
        events = await drain(
            agent._run_locked(session, run_input(messages=[]))
        )
        assert events == []
        assert conversation.sent == []

    async def test_a_queued_bridge_event_is_still_drained_on_an_empty_run(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        bridge.emit(
            ToolCallStartEvent(
                type="TOOL_CALL_START", tool_call_id="tc-1", tool_call_name="x"
            )
        )
        session = make_session(FakeConversation([[]]), bridge)
        events = await drain(agent._run_locked(session, run_input(messages=[])))
        assert [e.type for e in events] == ["TOOL_CALL_START"]

    async def test_a_blank_user_message_is_not_treated_as_a_prompt(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("x", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(messages=[UserMessage(id="m1", role="user", content="   ")]),
            )
        )
        assert conversation.sent == []

    async def test_a_new_prompt_while_parked_abandons_the_stale_request(self):
        """The user moved on, so the old park must be released.

        Keeping it looks safer but is not: the harness stays blocked inside our
        coroutine, `_steps_with_bridge` sees `has_pending` and returns before
        reading a single step, so the new turn's output is silently dropped and
        an exception from the harness never surfaces. `is_parked` also stays
        true, so the idle sweeper never reclaims the session.
        """
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        (tool,) = bridge.build_frontend_tools([tool_def])
        parked = {}

        async def on_send():
            # Only the FIRST turn parks; setdefault would evaluate its default
            # eagerly and spawn a second task on the new prompt.
            if "t" not in parked:
                parked["t"] = asyncio.create_task(tool())

        conversation = FakeConversation(
            [[BLOCK], [text_step("hello", index=5, done=True)]], on_send=on_send
        )
        session = make_session(conversation, bridge)

        await asyncio.wait_for(
            drain(agent._run_locked(session, run_input(tools=[tool_def]))), 10
        )
        assert session.is_parked

        events = await asyncio.wait_for(
            drain(
                agent._run_locked(
                    session,
                    run_input(
                        tools=[tool_def],
                        messages=[UserMessage(id="m2", role="user", content="also this")],
                    ),
                )
            ),
            10,
        )

        # The new turn's output reaches the client...
        assert "TEXT_MESSAGE_CONTENT" in [e.type for e in events]
        assert "".join(
            e.delta for e in events if e.type == "TEXT_MESSAGE_CONTENT"
        ) == "hello"
        # ...and the stale park is released, so the session can be reclaimed.
        assert not session.is_parked
        assert await asyncio.wait_for(parked["t"], 1)

    async def test_an_error_while_parked_releases_the_park(self):
        """A run that fails with something still parked must not pin the session.

        Isolates the error path specifically: this is a RESUME run (no new user
        prompt), so the new-prompt abandon cannot mask it. The failure arrives
        through the `__anext__()` future the previous run left in flight, which
        is the only way an error reaches a parked turn.
        """
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        other_def = AGUITool(
            name="set_font",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        # Two DIFFERENT tools: per-turn dedup means two calls to the same tool
        # would only ever park once, leaving nothing behind to leak.
        first_tool, second_tool = bridge.build_frontend_tools([tool_def, other_def])

        answered = asyncio.create_task(first_tool(theme="dark"))
        still_parked = asyncio.create_task(second_tool(theme="light"))
        await asyncio.sleep(0.05)
        starts = [e for e in bridge.drain() if e.type == "TOOL_CALL_START"]

        session = make_session(FakeConversation([[]]), bridge)
        # The in-flight step future already carries the harness failure.
        failed: asyncio.Future = asyncio.get_running_loop().create_future()
        failed.set_exception(ag_types.AntigravityExecutionError("upstream 500"))
        session.step_iter = _NullIterator()
        session.pending_step = failed

        events = await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def, other_def],
                    messages=[
                        UserMessage(id="m1", role="user", content="theme it"),
                        ToolMessage(
                            id="m2",
                            role="tool",
                            content="ok",
                            tool_call_id=starts[0].tool_call_id,
                        ),
                    ],
                ),
            )
        )

        assert [e.type for e in events][-1] == "RUN_ERROR"
        assert "upstream 500" in events[-1].message
        assert not session.is_parked, "the surviving park still pins the session"
        await asyncio.wait_for(answered, 1)
        await asyncio.wait_for(still_parked, 1)


class _NullIterator:
    """A step iterator that is never advanced (the pending future stands in)."""

    async def __anext__(self):  # pragma: no cover - never reached
        raise StopAsyncIteration

    async def aclose(self):
        return None


class TestCancellation:
    async def test_cancellation_mid_stream_is_reported_as_cancelled(self):
        """A cancellation is not a successful run.

        It must also be reported identically wherever it surfaces: the handler
        in `run()` already emits RUN_ERROR/CANCELLED, so the in-loop path
        emitting RUN_FINISHED made the outcome depend on timing.
        """
        agent = AntigravityAgent()
        session = make_session(
            FakeConversation([[ag_types.AntigravityCancelledError("client went away")]])
        )
        events = await drain(agent._run_locked(session, run_input()))
        types = [e.type for e in events]
        assert types[-1] == "RUN_ERROR"
        assert events[-1].code == "CANCELLED"
        assert "RUN_FINISHED" not in types

    async def test_cancellation_is_reported_the_same_from_either_path(self):
        """In-loop and startup cancellations must not disagree."""
        agent = AntigravityAgent()
        in_loop = make_session(
            FakeConversation([[ag_types.AntigravityCancelledError("gone")]])
        )
        inner = await drain(agent._run_locked(in_loop, run_input()))

        async def boom(*args, **kwargs):
            raise ag_types.AntigravityCancelledError("gone")

        agent._sessions.get_or_create = boom
        outer = [e async for e in agent.run(run_input())]

        assert inner[-1].type == outer[-1].type == "RUN_ERROR"
        assert inner[-1].code == outer[-1].code == "CANCELLED"

    async def test_cancellation_during_session_startup_is_its_own_error_code(self):
        agent = AntigravityAgent()

        async def cancelled(*args, **kwargs):
            raise ag_types.AntigravityCancelledError("gone")

        agent._sessions.get_or_create = cancelled
        events = await drain(agent.run(run_input()))
        assert [e.type for e in events] == ["RUN_STARTED", "RUN_ERROR"]
        assert events[-1].code == "CANCELLED"


class TestSessionLimit:
    async def test_session_limit_surfaces_as_a_dedicated_error_code(self):
        agent = AntigravityAgent()

        async def over_limit(*args, **kwargs):
            raise SessionLimitExceeded("50 of 50 in use.")

        agent._sessions.get_or_create = over_limit
        events = await drain(agent.run(run_input()))
        assert [e.type for e in events] == ["RUN_STARTED", "RUN_ERROR"]
        assert events[-1].code == "SESSION_LIMIT"
        assert "50 of 50" in events[-1].message

    async def test_run_finished_is_not_appended_after_a_terminal_run_error(self):
        """Exactly one terminal event: RUN_FINISHED must never follow RUN_ERROR."""
        agent = AntigravityAgent()
        session = make_session(
            FakeConversation([[ag_types.AntigravityExecutionError("boom")]])
        )
        agent._sessions.get_or_create = _fixed_session(session)
        types = [e.type async for e in agent.run(run_input())]
        assert types.count("RUN_FINISHED") == 0
        assert types.count("RUN_ERROR") == 1

    async def test_the_session_lock_serializes_concurrent_runs(self):
        """AG-UI clients retry; the SDK rejects concurrent receive_steps()."""
        agent = AntigravityAgent()
        session = make_session(
            FakeConversation(
                [[text_step("one", done=True)], [text_step("two", done=True)]]
            )
        )
        agent._sessions.get_or_create = _fixed_session(session)

        async def go(run_id):
            return [e.type async for e in agent.run(run_input(run_id=run_id))]

        first, second = await asyncio.gather(go("r1"), go("r2"))
        for types in (first, second):
            assert types[0] == "RUN_STARTED"
            assert types[-1] == "RUN_FINISHED"

    @pytest.mark.parametrize(
        "exc",
        [
            SessionLimitExceeded("full"),
            ag_types.AntigravityCancelledError("gone"),
            RuntimeError("bookkeeping blew up"),
        ],
    )
    async def test_a_failure_after_the_terminal_event_adds_no_second_one(self, exc):
        """Exactly one terminal event, whatever goes wrong on the way out.

        Armed by the terminal event rather than by a call count: the run also
        touches the session while streaming (so a long turn does not look idle
        to the sweeper), and counting would trip on that instead.
        """
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        armed = {"yes": False}
        real_touch = session.touch

        def touch():
            if armed["yes"]:
                raise exc
            real_touch()

        session.touch = touch
        agent._sessions.get_or_create = _fixed_session(session)

        types = []
        async for event in agent.run(run_input()):
            types.append(event.type)
            if event.type in ("RUN_FINISHED", "RUN_ERROR"):
                armed["yes"] = True

        assert types.count("RUN_FINISHED") + types.count("RUN_ERROR") == 1
        assert types[-1] == "RUN_FINISHED"

    async def test_the_session_is_touched_around_the_run(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        session.last_activity = 0.0
        agent._sessions.get_or_create = _fixed_session(session)
        await drain(agent.run(run_input()))
        assert session.last_activity > 0.0


def _fixed_session(session):
    async def _get_or_create(thread_id, *, signature, factory, bridge_factory=None):
        return session

    return _get_or_create


class TestErrorSteps:
    """The SDK raises only for source=SYSTEM with HTTP 400/401/403. Everything
    else -- rate limits, 5xx, model-side failures -- is *yielded* as a step with
    status=ERROR, so a loop that only catches exceptions calls a failed run a
    success."""

    def _error_step(self, source, message="rate limited", index=1):
        return ag_types.Step(
            id=f"traj:{index}",
            step_index=index,
            type=ag_types.StepType.TEXT_RESPONSE,
            source=source,
            target=ag_types.StepTarget.USER,
            status=ag_types.StepStatus.ERROR,
            error=message,
        )

    @pytest.mark.parametrize(
        "source", [ag_types.StepSource.MODEL, ag_types.StepSource.SYSTEM]
    )
    async def test_an_error_step_ends_the_run_as_run_error(self, source):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[self._error_step(source)]]))
        events = await drain(agent._run_locked(session, run_input()))

        types = [e.type for e in events]
        assert "RUN_ERROR" in types, types
        assert "RUN_FINISHED" not in types
        assert "rate limited" in events[-1].message

    async def test_partial_text_is_closed_before_the_error(self):
        agent = AntigravityAgent()
        session = make_session(
            FakeConversation(
                [[text_step("partial answer"), self._error_step(
                    ag_types.StepSource.MODEL, "upstream 503", index=2)]]
            )
        )
        events = await drain(agent._run_locked(session, run_input()))
        types = [e.type for e in events]
        assert types.index("TEXT_MESSAGE_END") < types.index("RUN_ERROR")
        assert "upstream 503" in events[-1].message

    async def test_a_successful_step_is_unaffected(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("fine", done=True)]]))
        events = await drain(agent._run_locked(session, run_input()))
        assert [e.type for e in events][-1] == "RUN_FINISHED"


class TestFailureWhileParked:
    """A park lasts as long as the human does -- the longest window in the
    design for the harness to die unobserved."""

    async def test_a_failure_that_landed_while_parked_is_surfaced(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("ignored", done=True)]]))
        failed: asyncio.Future = asyncio.get_running_loop().create_future()
        failed.set_exception(ag_types.AntigravityExecutionError("harness died"))
        session.pending_step = failed

        events = await drain(agent._run_locked(session, run_input()))

        assert [e.type for e in events] == ["RUN_ERROR"]
        assert "harness died" in events[-1].message

    async def test_a_clean_park_does_not_invent_a_failure(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("hi", done=True)]])
        session = make_session(conversation)
        pending: asyncio.Future = asyncio.get_running_loop().create_future()
        pending.cancel()
        session.pending_step = pending

        events = await drain(agent._run_locked(session, run_input()))
        assert [e.type for e in events][-1] == "RUN_FINISHED"

    async def test_a_stale_failure_does_not_swallow_a_prompt_sent_with_a_resume(self):
        """One POST can carry both the answer to a parked question and new
        user text. If the harness died while parked, the resumed path used to
        send the text onto the dead conversation and record it as forwarded,
        so the run errored *and* the client's retry found nothing left to send.
        """
        agent = AntigravityAgent()
        bridge = UIBridge()
        hook = bridge.build_interaction_hook()
        spec = ag_types.AskQuestionInteractionSpec(
            questions=[ag_types.AskQuestionEntry(question="Which?", options=[])]
        )
        question = asyncio.create_task(hook.run(None, spec))
        await asyncio.sleep(0.05)
        interrupt_id = bridge.pending_interrupts()[0].id

        conversation = FakeConversation(
            [[text_step("ignored", done=True)], [text_step("answer", done=True)]]
        )
        session = make_session(conversation, bridge, forwarded={"m1"})
        failed: asyncio.Future = asyncio.get_running_loop().create_future()
        failed.set_exception(ag_types.AntigravityExecutionError("harness died"))
        session.pending_step = failed

        payload = run_input(
            messages=[
                UserMessage(id="m1", role="user", content="hi"),
                UserMessage(id="m2", role="user", content="next"),
            ],
            resume=[
                ResumeEntry(interrupt_id=interrupt_id, payload="purple", status="resolved")
            ],
        )
        first = await drain(agent._run_locked(session, payload))
        assert first[-1].type == "RUN_ERROR"
        assert "harness died" in first[-1].message
        assert conversation.sent == [], "the prompt went onto a dead conversation"
        assert "m2" not in session.forwarded_prompts, "the prompt was recorded as sent"
        await asyncio.wait_for(question, 1)

        second = await drain(agent._run_locked(session, payload))
        assert conversation.sent == ["next"], "the retry was swallowed"
        assert second[-1].type == "RUN_FINISHED"


class TestEndOfTurnWhileParked:
    """The harness backgrounds a slow custom tool and goes idle, so the
    in-flight __anext__() left over from a parked run routinely completes with
    StopAsyncIteration. That is the turn ending, not the harness failing."""

    async def test_a_normal_end_of_turn_does_not_abort_the_next_prompt(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("new answer", index=7, done=True)]])
        session = make_session(conversation)

        ended: asyncio.Future = asyncio.get_running_loop().create_future()
        ended.set_exception(StopAsyncIteration())
        session.pending_step = ended
        session.step_iter = _NullIterator()

        events = await drain(
            agent._run_locked(
                session,
                run_input(messages=[UserMessage(id="m2", role="user", content="next")]),
            )
        )

        types = [e.type for e in events]
        assert "RUN_ERROR" not in types, types
        assert conversation.sent == ["next"], "the new prompt must reach the harness"
        assert "".join(
            e.delta for e in events if e.type == "TEXT_MESSAGE_CONTENT"
        ) == "new answer"


class TestPromptAlongsideAnswer:
    """Clients flush the tool result and whatever the user typed in one POST."""

    def _tool_def(self):
        return AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )

    async def test_a_user_message_after_the_tool_answer_is_still_sent(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = self._tool_def()
        (tool,) = bridge.build_frontend_tools([tool_def])
        task = asyncio.create_task(tool())
        await asyncio.sleep(0.05)
        call_id = [e for e in bridge.drain() if e.type == "TOOL_CALL_START"][0].tool_call_id

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def],
                    messages=[
                        UserMessage(id="m1", role="user", content="theme it"),
                        ToolMessage(id="m2", role="tool", content="dark",
                                    tool_call_id=call_id),
                        UserMessage(id="m3", role="user", content="and also this"),
                    ],
                ),
            )
        )
        await asyncio.wait_for(task, 1)
        assert conversation.sent == ["and also this"]

    async def test_the_turns_original_prompt_is_not_replayed_on_resume(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        tool_def = self._tool_def()
        (tool,) = bridge.build_frontend_tools([tool_def])
        task = asyncio.create_task(tool())
        await asyncio.sleep(0.05)
        call_id = [e for e in bridge.drain() if e.type == "TOOL_CALL_START"][0].tool_call_id

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def],
                    messages=[
                        UserMessage(id="m1", role="user", content="theme it"),
                        ToolMessage(id="m2", role="tool", content="dark",
                                    tool_call_id=call_id),
                    ],
                ),
            )
        )
        await asyncio.wait_for(task, 1)
        assert conversation.sent == [], "re-sending would run the whole turn again"


class TestStructuredOutputValidation:
    async def test_an_unknown_structured_output_mode_is_rejected(self):
        """The translator routes on != 'custom' and capabilities on == 'state',
        so a third value would make the agent emit what it says it cannot."""
        with pytest.raises(ValueError, match="structured_output_as"):
            AntigravityAgent(structured_output_as="snapshot")


class TestLongTurnKeepsItsSessionAlive:
    """`last_activity` is only stamped around the run, so a single Antigravity
    turn that outlives `session_timeout_seconds` would look idle to the sweeper
    and be reclaimed mid-stream."""

    async def test_streaming_keeps_the_session_out_of_the_sweeper(self):
        import time as _time

        from ag_ui_antigravity.session_manager import SessionManager

        agent = AntigravityAgent()
        manager = SessionManager(session_timeout_seconds=60)

        class AgingConversation(FakeConversation):
            """Each step costs more than the whole idle timeout."""

            def __init__(self, scripts, session_ref):
                super().__init__(scripts)
                self._session_ref = session_ref

            async def receive_steps(self):
                async for item in super().receive_steps():
                    self._session_ref["s"].last_activity -= 600
                    yield item

        ref = {}
        conversation = AgingConversation(
            [[text_step("a"), text_step("b"), text_step("c", done=True)]], ref
        )
        session = make_session(conversation)
        ref["s"] = session

        await drain(agent._run_locked(session, run_input()))

        assert not manager._expired(session, _time.monotonic()), (
            "a turn that streamed for longer than the idle timeout was left "
            "looking idle, so the sweeper would tear it down mid-run"
        )


class TestPromptIdentity:
    """Which user message to forward is decided by identity, not position.

    Position fails both ways: a ToolMessage left over from an earlier turn
    makes the current turn's prompt look 'new' and replays the whole turn,
    while a run resumed purely by a `resume` entry has no ToolMessage to
    anchor against and drops genuinely new text."""

    async def test_a_stale_tool_message_does_not_replay_the_turns_prompt(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, forwarded={"turn1", "turn2"})

        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="turn1", role="user", content="TURN ONE"),
                        # a tool answer from the FIRST turn
                        ToolMessage(id="t1", role="tool", content="done",
                                    tool_call_id="old"),
                        UserMessage(id="turn2", role="user", content="TURN TWO"),
                    ]
                ),
            )
        )
        assert conversation.sent == [], "TURN TWO was already forwarded"

    async def test_new_text_is_forwarded_even_with_no_tool_message(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, forwarded={"turn1"})

        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="turn1", role="user", content="TURN ONE"),
                        UserMessage(id="turn2", role="user", content="TURN TWO"),
                    ]
                ),
            )
        )
        assert conversation.sent == ["TURN TWO"]

    async def test_a_forwarded_prompt_is_recorded_so_the_next_run_skips_it(self):
        agent = AntigravityAgent()
        conversation = FakeConversation(
            [[text_step("a", done=True)], [text_step("b", done=True)]]
        )
        session = make_session(conversation)
        payload = run_input(
            messages=[UserMessage(id="only", role="user", content="hello")]
        )

        await drain(agent._run_locked(session, payload))
        await drain(agent._run_locked(session, payload))

        assert conversation.sent == ["hello"], "the same message went twice"
        assert "only" in session.forwarded_prompts


class TestPromptRecordedOnlyAfterSend:
    """Recording the id before the send makes a failed send look delivered, so
    the client's retry is swallowed and the run reports success."""

    async def test_a_failed_send_leaves_the_prompt_retryable(self):
        agent = AntigravityAgent()

        class RefusingConversation(FakeConversation):
            def __init__(self):
                super().__init__([[text_step("ok", done=True)]])
                self.fail = True

            async def send(self, prompt):
                if self.fail:
                    raise ag_types.AntigravityConnectionError("socket reset")
                await super().send(prompt)

        conversation = RefusingConversation()
        session = make_session(conversation)
        agent._sessions.get_or_create = _fixed_session(session)
        payload = run_input(
            messages=[UserMessage(id="m1", role="user", content="important")]
        )

        first = [e async for e in agent.run(payload)]
        assert first[-1].type == "RUN_ERROR"
        assert "m1" not in session.forwarded_prompts, "a failed send was recorded"

        conversation.fail = False
        second = await drain(agent._run_locked(session, payload))
        assert conversation.sent == ["important"], "the retry was swallowed"
        assert second[-1].type == "RUN_FINISHED"

    async def test_a_stale_failure_return_does_not_consume_the_prompt(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        failed: asyncio.Future = asyncio.get_running_loop().create_future()
        failed.set_exception(ag_types.AntigravityExecutionError("harness died"))
        session.pending_step = failed

        payload = run_input(
            messages=[UserMessage(id="m1", role="user", content="important")]
        )
        events = await drain(agent._run_locked(session, payload))
        assert events[-1].type == "RUN_ERROR"
        assert "m1" not in session.forwarded_prompts
        assert conversation.sent == []


class TestMultimodalPrompt:
    async def test_text_parts_of_a_list_message_are_forwarded(self):
        """A list-shaped message must not silently become a no-op run."""
        from ag_ui.core import TextInputContent

        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(
                            id="m1",
                            role="user",
                            content=[TextInputContent(type="text", text="hello")],
                        )
                    ]
                ),
            )
        )
        assert conversation.sent == ["hello"]

    async def test_a_message_with_no_text_parts_does_not_replay_an_older_turn(self):
        """An image the harness cannot fetch becomes a note for the model; the
        run must not fall back to a prompt the harness already has."""
        from ag_ui.core import ImageInputContent, InputContentUrlSource

        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(id="m1", role="user", content="earlier turn"),
                        UserMessage(
                            id="m2",
                            role="user",
                            content=[
                                ImageInputContent(
                                    type="image",
                                    mime_type="image/png",
                                    source=InputContentUrlSource(
                                        type="url", value="https://example.com/a.png"
                                    ),
                                )
                            ],
                        ),
                    ]
                ),
            )
        )
        assert conversation.sent == [
            "[Attached image was not forwarded: only inline attachments reach "
            "this agent.]"
        ]

    async def test_an_inline_image_reaches_the_harness_as_media(self):
        import base64

        from ag_ui.core import DataSource, ImagePart, TextPart
        from google.antigravity import types as ag_types

        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 8
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("a logo", done=True)]])
        session = make_session(conversation)
        await drain(
            agent._run_locked(
                session,
                run_input(
                    messages=[
                        UserMessage(
                            id="m1",
                            role="user",
                            content=[
                                TextPart(type="text", text="what is this?"),
                                ImagePart(
                                    type="image",
                                    source=DataSource(
                                        type="data",
                                        value=base64.b64encode(png).decode(),
                                        mime_type="image/png",
                                    ),
                                ),
                            ],
                        )
                    ]
                ),
            )
        )
        (sent,) = conversation.sent
        assert sent[0] == "what is this?"
        assert isinstance(sent[1], ag_types.Image) and sent[1].data == png


class TestForcedCloseDuringARun:
    """A forced close cancels the future the run stashed on the session.
    `CancelledError` is a BaseException, so a bare one escapes both `run()` and
    the SSE writer and the client gets no terminal event at all."""

    async def test_a_forced_close_still_ends_the_run_with_a_terminal_event(self):
        from ag_ui_antigravity.session_manager import AntigravitySession

        agent = AntigravityAgent()
        conversation = FakeConversation([[BLOCK]])
        session = make_session(conversation)
        agent._sessions.get_or_create = _fixed_session(session)
        agent._sessions._sessions["t1"] = session

        events = []
        run = agent.run(run_input())

        # Start the run, let it reach the blocking read, then cancel the future
        # it stashed -- exactly what a forced close does.
        task = asyncio.create_task(asyncio.wait_for(_drain(run, events), 5))
        await asyncio.sleep(0.1)
        assert session.pending_step is not None, "the run never reached a read"
        session.pending_step.cancel()
        await task

        types = [e.type for e in events]
        terminals = [t for t in types if t in ("RUN_FINISHED", "RUN_ERROR")]
        assert len(terminals) == 1, f"expected one terminal event, got {types}"
        assert terminals[0] == "RUN_ERROR"
        assert events[-1].code == "CANCELLED"


async def _drain(run, events):
    async for event in run:
        events.append(event)


class TestSessionTornDownMidRun:
    """A forced close pops the session from the manager, but the run holds a
    direct reference and may be suspended in an await. Resuming onto it drives
    a shut-down harness and parks requests on a bridge that was already failed
    -- all on an object no sweeper can reach again."""

    async def test_a_run_aborts_when_its_session_is_closed_underneath_it(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("should not stream", done=True)]])
        session = make_session(conversation)
        agent._sessions._sessions["t1"] = session
        agent._sessions.get_or_create = _fixed_session(session)

        # Torn down between runs, exactly as a forced close leaves it.
        await agent._sessions.close("t1")
        assert session.closed

        events = [e async for e in agent.run(run_input())]
        types = [e.type for e in events]

        assert types[-1] == "RUN_ERROR"
        assert events[-1].code == "CANCELLED"
        assert conversation.sent == [], "drove a harness that was shut down"

    async def test_a_close_during_send_does_not_park_on_a_dead_session(self):
        agent = AntigravityAgent()

        class ClosingConversation(FakeConversation):
            def __init__(self, session_ref):
                super().__init__([[text_step("late", done=True)]])
                self._ref = session_ref

            async def send(self, prompt):
                # The manager tears the session down while we are suspended.
                self._ref["s"].closed = True
                await super().send(prompt)

        ref = {}
        conversation = ClosingConversation(ref)
        session = make_session(conversation)
        ref["s"] = session
        agent._sessions.get_or_create = _fixed_session(session)

        events = [e async for e in agent.run(run_input())]
        assert events[-1].type == "RUN_ERROR"
        assert events[-1].code == "CANCELLED"
        assert not session.is_parked, "left a request parked on a dead session"

    async def test_a_live_session_is_unaffected(self):
        agent = AntigravityAgent()
        conversation = FakeConversation([[text_step("fine", done=True)]])
        session = make_session(conversation)
        agent._sessions.get_or_create = _fixed_session(session)
        events = [e async for e in agent.run(run_input())]
        assert events[-1].type == "RUN_FINISHED"
        assert conversation.sent == ["hi"]

    async def test_a_close_mid_stream_is_reported_as_cancelled(self):
        """`yield step` suspends in the SSE writer awaiting the socket.

        A forced close landing there sets `step_iter = None`; resuming without
        a guard raises AttributeError, so a deliberate operator shutdown
        reaches the client as an agent bug with internal exception text.
        """
        agent = AntigravityAgent()
        conversation = FakeConversation(
            [[text_step("one"), text_step("two"), text_step("three", done=True)]]
        )
        session = make_session(conversation)
        agent._sessions._sessions["t1"] = session
        agent._sessions.get_or_create = _fixed_session(session)

        events = []
        async for event in agent.run(run_input()):
            events.append(event)
            # Close while the consumer holds the run mid-stream, exactly as an
            # awaiting SSE writer would.
            if event.type == "TEXT_MESSAGE_CONTENT" and not session.closed:
                await agent._sessions.close("t1")

        types = [e.type for e in events]
        assert types[-1] == "RUN_ERROR"
        assert events[-1].code == "CANCELLED", events[-1].message
        assert "AttributeError" not in (events[-1].message or "")
        assert len([t for t in types if t in ("RUN_FINISHED", "RUN_ERROR")]) == 1

    async def test_the_cancellation_reason_reaches_the_client(self):
        """'session closed' and 'client disconnected' differ operationally."""
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("x", done=True)]]))
        session.closed = True
        agent._sessions.get_or_create = _fixed_session(session)

        events = [e async for e in agent.run(run_input())]
        assert events[-1].code == "CANCELLED"
        assert "closed while the run was in progress" in events[-1].message


class TestChannelsStyleResume:
    """CopilotKit Channels answers an interrupt through forwardedProps.

    Its run loop re-enters an interrupted run with
    `runAgent({ forwardedProps: { command: resume } })` rather than AG-UI's
    `resume` field, and sends no interrupt id -- it tracks a single outstanding
    interrupt per thread. Reading only `resume` left the tool parked forever,
    which looks like a bot that has silently gone quiet.
    """

    async def _park_a_question(self, bridge):
        hook = bridge.build_interaction_hook()
        spec = ag_types.AskQuestionInteractionSpec(
            questions=[ag_types.AskQuestionEntry(question="Which?", options=[])]
        )
        task = asyncio.create_task(hook.run(None, spec))
        await asyncio.sleep(0.05)
        return task

    async def test_a_bare_command_resolves_the_single_parked_request(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        task = await self._park_a_question(bridge)

        conversation = FakeConversation([[text_step("answered", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session, run_input(forwarded_props={"command": "purple"})
            )
        )
        result = await asyncio.wait_for(task, 1)
        assert result.responses[0].freeform_response == "purple"

    async def test_an_explicit_interrupt_id_is_honoured(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        task = await self._park_a_question(bridge)
        interrupt_id = bridge.pending_interrupts()[0].id

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    forwarded_props={
                        "command": {
                            "interruptId": interrupt_id,
                            "payload": "green",
                        }
                    }
                ),
            )
        )
        result = await asyncio.wait_for(task, 1)
        assert result.responses[0].freeform_response == "green"

    async def test_a_cancelled_command_cancels_the_request(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        task = await self._park_a_question(bridge)
        interrupt_id = bridge.pending_interrupts()[0].id

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    forwarded_props={
                        "command": {
                            "interruptId": interrupt_id,
                            "status": "cancelled",
                        }
                    }
                ),
            )
        )
        result = await asyncio.wait_for(task, 1)
        # The hook reports a cancellation rather than inventing an answer.
        assert result is not None

    async def test_an_ambiguous_command_resolves_nothing(self):
        """Two parked requests and no id: guessing would answer the wrong one."""
        agent = AntigravityAgent()
        bridge = UIBridge()
        first = await self._park_a_question(bridge)
        second = await self._park_a_question(bridge)
        assert len(bridge.pending_ids()) == 2

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session, run_input(forwarded_props={"command": "purple"})
            )
        )
        assert not first.done() and not second.done()
        for task in (first, second):
            task.cancel()

    async def test_a_command_with_nothing_parked_is_ignored(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        conversation = FakeConversation([[text_step("hi", done=True)]])
        session = make_session(conversation, bridge)
        events = await drain(
            agent._run_locked(
                session, run_input(forwarded_props={"command": "purple"})
            )
        )
        # Not an error -- the run proceeds as an ordinary turn.
        assert events[-1].type == "RUN_FINISHED"

    async def test_unrelated_forwarded_props_are_left_alone(self):
        agent = AntigravityAgent()
        bridge = UIBridge()
        task = await self._park_a_question(bridge)

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session, run_input(forwarded_props={"somethingElse": 1})
            )
        )
        assert not task.done(), "a prop that is not `command` must not resolve"
        task.cancel()

    async def test_a_bare_command_does_not_resolve_a_parked_frontend_tool(self):
        """A command answers an interrupt. A frontend tool is not one: its
        result arrives as a ToolMessage, and letting the command stand in for
        it would hand the model a user's reply as the tool's return value."""
        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        task = asyncio.create_task(tool())
        await asyncio.sleep(0.05)
        bridge.drain()

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        agent._sessions.get_or_create = _fixed_session(session)
        events = await drain(
            agent.run(
                run_input(tools=[tool_def], forwarded_props={"command": "purple"}),
            )
        )
        assert not task.done(), "the command was taken as the tool's result"
        # Nothing to answer and nothing new to say: an ordinary, empty run.
        assert [e.type for e in events] == ["RUN_STARTED", "RUN_FINISHED"]
        task.cancel()

    async def test_a_bare_command_picks_the_interrupt_beside_a_parked_frontend_tool(
        self,
    ):
        """Only interrupts count toward "the single parked request"."""
        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        tool_task = asyncio.create_task(tool())
        question = await self._park_a_question(bridge)
        bridge.drain()
        assert len(bridge.pending_ids()) == 2

        conversation = FakeConversation([[text_step("answered", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(tools=[tool_def], forwarded_props={"command": "purple"}),
            )
        )
        result = await asyncio.wait_for(question, 1)
        assert result.responses[0].freeform_response == "purple"
        assert not tool_task.done()
        tool_task.cancel()


class TestToolContractSignature:
    """The session signature must cover the whole tool contract.

    Antigravity fixes its tool configuration when the connection is made, so a
    session is only reusable while the client's tools are *identical*. Hashing
    names alone let a tool whose schema or description changed -- under the
    same name -- keep talking to a session built for the old contract.
    """

    def _tool(self, **overrides):
        spec = dict(
            name="set_theme",
            description="Sets the theme",
            parameters={"type": "object", "properties": {"theme": {"type": "string"}}},
        )
        spec.update(overrides)
        return AGUITool(**spec)

    async def _signatures_for(self, *tool_lists):
        agent = AntigravityAgent()
        seen = []
        session = make_session(FakeConversation([[text_step("ok", done=True)]] * 3))

        async def capture(thread_id, *, signature, factory, bridge_factory=None):
            seen.append(signature)
            return session

        agent._sessions.get_or_create = capture
        for tools in tool_lists:
            await drain(agent.run(run_input(tools=tools, messages=[])))
        return seen

    async def test_a_schema_change_under_the_same_name_changes_the_signature(self):
        before, after = await self._signatures_for(
            [self._tool()],
            [
                self._tool(
                    parameters={
                        "type": "object",
                        "properties": {"theme": {"type": "string", "enum": ["dark"]}},
                    }
                )
            ],
        )
        assert before != after

    async def test_a_description_change_under_the_same_name_changes_the_signature(
        self,
    ):
        before, after = await self._signatures_for(
            [self._tool()], [self._tool(description="Sets the colour theme")]
        )
        assert before != after

    async def test_an_identical_tool_set_keeps_the_signature(self):
        before, after = await self._signatures_for([self._tool()], [self._tool()])
        assert before == after


class TestSharedStateThroughTheRun:
    """experimental_get_state()/experimental_set_state() as a client sees them: through _run_locked."""

    @staticmethod
    def _delegating_bridge():
        bridge = UIBridge()

        async def delegate(task: str) -> str:
            """Delegates a task.

            Args:
              task: The task.
            """
            state = experimental_get_state()
            experimental_set_state(
                {**state, "delegations": state.get("delegations", []) + [task]}
            )
            return "done"

        (tool,) = bridge.build_server_tools([delegate])
        return bridge, tool

    async def test_a_tool_write_reaches_the_run_before_it_finishes(self):
        agent = AntigravityAgent()
        bridge, tool = self._delegating_bridge()

        async def on_send():
            await tool(task="research")

        conversation = FakeConversation(
            [[text_step("ok", done=True)]], on_send=on_send
        )
        session = make_session(conversation, bridge)
        events = await drain(
            agent._run_locked(session, run_input(state={"delegations": []}))
        )
        types = [e.type for e in events]
        snapshots = [e for e in events if e.type == "STATE_SNAPSHOT"]
        assert [s.snapshot for s in snapshots] == [{"delegations": ["research"]}]
        assert types.index("STATE_SNAPSHOT") < types.index("TOOL_CALL_RESULT")
        assert types[-1] == "RUN_FINISHED"

    async def test_the_tool_sees_the_state_the_run_arrived_with(self):
        agent = AntigravityAgent()
        bridge, tool = self._delegating_bridge()

        async def on_send():
            await tool(task="write")

        conversation = FakeConversation(
            [[text_step("ok", done=True)]], on_send=on_send
        )
        session = make_session(conversation, bridge)
        events = await drain(
            agent._run_locked(
                session,
                run_input(state={"delegations": ["research"], "theme": "dark"}),
            )
        )
        (snapshot,) = [e.snapshot for e in events if e.type == "STATE_SNAPSHOT"]
        # Keys the tool did not touch survive: it replaced state it had read.
        assert snapshot == {"delegations": ["research", "write"], "theme": "dark"}

    async def test_a_write_while_parked_survives_the_stale_resume_state(self):
        """The turn parked on a frontend tool; a server tool then wrote state.

        The resume run's client state predates that write. The write must win
        and reach the client on the resume run.
        """
        agent = AntigravityAgent()
        bridge, server_tool = self._delegating_bridge()
        tool_def = AGUITool(
            name="set_theme",
            description="",
            parameters={"type": "object", "properties": {}},
        )
        (frontend_tool,) = bridge.build_frontend_tools([tool_def])

        parked = asyncio.create_task(frontend_tool())
        await asyncio.sleep(0.05)
        tool_call_id = _tool_call_id(bridge.drain())
        bridge.adopt_client_state({"delegations": []})
        # No run is attached: this snapshot is queued, not yet delivered.
        await server_tool(task="critique")

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        events = await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def],
                    state={"delegations": []},
                    messages=_resume_messages(tool_call_id),
                ),
            )
        )
        assert await asyncio.wait_for(parked, 1) == "dark"
        snapshots = [e.snapshot for e in events if e.type == "STATE_SNAPSHOT"]
        assert snapshots == [{"delegations": ["critique"]}]
        assert bridge.state == {"delegations": ["critique"]}


class TestProtocolVersion:
    """AG-UI 1.0 version negotiation: the producer states its own version."""

    async def test_run_started_declares_protocol_1_0(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        agent._sessions.get_or_create = _fixed_session(session)
        events = await drain(agent.run(run_input()))
        assert events[0].type == "RUN_STARTED"
        assert events[0].protocol_version == "1.0"

    async def test_its_own_version_not_an_echo_of_the_input(self):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        agent._sessions.get_or_create = _fixed_session(session)
        events = await drain(agent.run(run_input(protocol_version="1.3")))
        assert events[0].protocol_version == "1.0"

    async def test_a_newer_minor_is_served_with_a_warning(self, caplog):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        agent._sessions.get_or_create = _fixed_session(session)
        with caplog.at_level("WARNING", logger="ag_ui_antigravity.agent"):
            events = await drain(agent.run(run_input(protocol_version="1.3")))
        assert events[-1].type == "RUN_FINISHED"
        assert "newer than this adapter's 1.0" in caplog.text

    async def test_the_same_version_is_not_warned_about(self, caplog):
        agent = AntigravityAgent()
        session = make_session(FakeConversation([[text_step("hi", done=True)]]))
        agent._sessions.get_or_create = _fixed_session(session)
        with caplog.at_level("WARNING", logger="ag_ui_antigravity.agent"):
            await drain(agent.run(run_input(protocol_version="1.0")))
        assert "protocol" not in caplog.text


class TestContentPartToolResults:
    """AG-UI 1.0 lets ToolMessage.content be a list of content parts."""

    async def test_text_parts_reach_the_parked_tool_as_text(self):
        from ag_ui.core import TextPart

        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        parked = asyncio.create_task(tool())
        await asyncio.sleep(0.05)
        tool_call_id = _tool_call_id(bridge.drain())

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def],
                    messages=[
                        UserMessage(id="m1", role="user", content="hi"),
                        ToolMessage(
                            id="m2",
                            role="tool",
                            tool_call_id=tool_call_id,
                            content=[TextPart(text="dark"), TextPart(text="mode")],
                        ),
                    ],
                ),
            )
        )
        assert await asyncio.wait_for(parked, 1) == "dark\nmode"

    async def test_a_string_result_passes_through_unchanged(self):
        agent = AntigravityAgent()
        bridge, tool_def, tool = _frontend_tool_bridge()
        parked = asyncio.create_task(tool())
        await asyncio.sleep(0.05)
        tool_call_id = _tool_call_id(bridge.drain())

        conversation = FakeConversation([[text_step("ok", done=True)]])
        session = make_session(conversation, bridge, forwarded={"m1"})
        await drain(
            agent._run_locked(
                session,
                run_input(
                    tools=[tool_def],
                    messages=_resume_messages(tool_call_id, content="  spaced  "),
                ),
            )
        )
        assert await asyncio.wait_for(parked, 1) == "  spaced  "



def _tool_call(name="get_weather"):
    return ag_types.ToolCall(name=name, args={"location": "Tokyo"})


def _numbered_steps(count):
    for index in range(1, count + 1):
        yield text_step(f"step {index} ", index=index, done=True)


class TestToolBudgetHook:
    """The hook itself: the SDK awaits it before every tool call."""

    async def test_allows_up_to_the_limit_then_denies(self):
        bridge = UIBridge()
        halts = []

        async def halt():
            halts.append(True)

        bridge.on_tool_budget_exhausted(halt)
        hook = bridge.build_tool_budget_hook(3)

        results = [(await hook.run(None, _tool_call())).allow for _ in range(5)]
        await asyncio.sleep(0)

        assert results == [True, True, True, False, False]
        assert bridge.tool_budget_exhausted is True
        # Halted once, not once per denied call.
        assert halts == [True]

    async def test_the_count_starts_over_when_the_harness_starts_a_turn(self):
        bridge = UIBridge()
        hook = bridge.build_tool_budget_hook(2)
        turn_start = bridge.build_turn_start_hook()
        for _ in range(2):
            assert (await hook.run(None, _tool_call())).allow

        assert (await turn_start.run(None, "next prompt")).allow

        assert (await hook.run(None, _tool_call())).allow
        assert bridge.tool_budget_exhausted is False

    async def test_retiring_the_stream_does_not_reset_the_count(self):
        # A new prompt retires the stream before Conversation.send() drains
        # the still-running previous turn. That turn's remaining calls must
        # stay on its own budget, not get a fresh one.
        bridge = UIBridge()
        hook = bridge.build_tool_budget_hook(1)
        assert (await hook.run(None, _tool_call())).allow

        bridge.reset_turn()

        assert not (await hook.run(None, _tool_call())).allow

    async def test_denial_tells_the_model_why(self):
        bridge = UIBridge()
        hook = bridge.build_tool_budget_hook(1)
        await hook.run(None, _tool_call())

        result = await hook.run(None, _tool_call())

        assert result.allow is False
        assert "Tool call limit reached" in result.message


class TestMaxToolCallsPerTurn:
    @pytest.mark.parametrize("bad", [0, -1, True, 2.5, "5"])
    def test_rejects_invalid_limits(self, bad):
        with pytest.raises(ValueError, match="max_tool_calls_per_turn"):
            AntigravityAgent(max_tool_calls_per_turn=bad)

    async def test_a_halt_from_the_budget_reports_its_own_error_code(self):
        # The hook halts the turn; the harness then ends the stream as
        # cancelled. A reading run reports why, not a generic CANCELLED.
        agent = AntigravityAgent(max_tool_calls_per_turn=2)
        bridge = UIBridge()
        session = make_session(None, bridge=bridge)

        def script():
            yield text_step("working ", index=1, done=True)
            bridge.tool_budget_exhausted = True
            yield ag_types.AntigravityCancelledError("halted")

        session.agent.conversation = FakeConversation([script()])

        events = await drain(agent._run_locked(session, run_input()))

        assert events[-1].type == "RUN_ERROR"
        assert events[-1].code == "MAX_TOOL_CALLS_EXCEEDED"
        assert "2 tool calls" in events[-1].message

    async def test_an_ordinary_cancellation_is_still_cancelled(self):
        agent = AntigravityAgent(max_tool_calls_per_turn=2)
        session = make_session(
            FakeConversation([[ag_types.AntigravityCancelledError("closed")]])
        )

        events = await drain(agent._run_locked(session, run_input()))

        assert events[-1].code == "CANCELLED"

    async def test_the_halt_marks_the_session_for_a_rebuild_and_cancels(self):
        from ag_ui_antigravity.agent import _halt_for_tool_budget

        conversation = FakeConversation([])
        session = make_session(conversation)

        await _halt_for_tool_budget(session, "t1")

        assert session.halted is True
        assert conversation.cancel_calls == 1

    async def test_a_failing_cancel_still_marks_the_session(self):
        from ag_ui_antigravity.agent import _halt_for_tool_budget

        conversation = FakeConversation([])

        async def broken_cancel():
            raise RuntimeError("harness unreachable")

        conversation.cancel = broken_cancel
        session = make_session(conversation)

        await _halt_for_tool_budget(session, "t1")

        assert session.halted is True

    async def test_each_run_points_the_hook_at_its_session(self):
        agent = AntigravityAgent(max_tool_calls_per_turn=1)
        conversation = FakeConversation([[text_step("hi", done=True)]])
        session = make_session(conversation)
        agent._sessions.get_or_create = _fixed_session(session)

        await drain(agent.run(run_input()))
        # Fired later -- by the SDK, with or without a run reading the turn.
        await session.bridge._on_tool_budget_exhausted()

        assert session.halted is True
        assert conversation.cancel_calls == 1

    async def test_a_run_queued_behind_a_halt_gets_the_rebuilt_session(self):
        agent = AntigravityAgent(max_tool_calls_per_turn=5)

        class HaltableConversation(FakeConversation):
            async def send(self, prompt):
                if self.cancel_calls:
                    raise RuntimeError("connection closed after halt")
                await super().send(prompt)

        halted_conversation = HaltableConversation([])
        first = make_session(halted_conversation)
        rebuilt = make_session(
            FakeConversation([[text_step("ok", index=1, done=True)]])
        )

        def runaway():
            # FakeConversation yields to the loop between steps, so the second
            # run reaches get_or_create while this one is still streaming.
            for index in range(1, 20):
                yield text_step(f"s{index} ", index=index, done=True)
            first.halted = True
            halted_conversation.cancel_calls += 1
            first.bridge.tool_budget_exhausted = True
            yield ag_types.AntigravityCancelledError("halted")

        halted_conversation._scripts = [runaway()]

        async def get_or_create(thread_id, **kwargs):
            # SessionManager's rebuild, in miniature.
            return rebuilt if first.halted else first

        agent._sessions.get_or_create = get_or_create
        second_input = run_input(
            run_id="r2",
            messages=[
                UserMessage(id="m1", role="user", content="hi"),
                UserMessage(id="m2", role="user", content="again"),
            ],
        )

        first_events, second_events = await asyncio.wait_for(
            asyncio.gather(
                drain(agent.run(run_input())), drain(agent.run(second_input))
            ),
            timeout=10,
        )

        assert first_events[-1].code == "MAX_TOOL_CALLS_EXCEEDED"
        assert second_events[-1].type == "RUN_FINISHED", second_events[-1]

    async def test_the_denied_call_failing_first_is_reported_as_the_budget(self):
        # Measured live: the harness fails the denied tool step before the
        # halt arrives, so the run sees a step failure, not a cancellation.
        agent = AntigravityAgent(max_tool_calls_per_turn=5)
        bridge = UIBridge()
        session = make_session(None, bridge=bridge)
        failed = text_step("", index=2, done=True).model_copy(
            update={
                "status": ag_types.StepStatus.ERROR,
                "error": "denied by pre-tool hook: Tool call limit reached",
            }
        )

        def script():
            yield text_step("working ", index=1, done=True)
            bridge.tool_budget_exhausted = True
            yield failed

        session.agent.conversation = FakeConversation([script()])

        events = await drain(agent._run_locked(session, run_input()))

        assert events[-1].code == "MAX_TOOL_CALLS_EXCEEDED"
