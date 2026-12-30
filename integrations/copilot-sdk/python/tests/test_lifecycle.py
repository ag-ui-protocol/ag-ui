"""Session lifecycle regressions: lost-session recovery and resume-by-id."""

import asyncio
import inspect

import pytest
from ag_ui.core import ToolMessage
from copilot import CopilotClient
from test_agent import (
    FRONTEND_TOOL_TURN,
    TEXT_TURN,
    FakeClient,
    FakeEvent,
    FakeSession,
    collect,
    make_input,
)

from ag_ui_copilot_sdk import CopilotAgent
from ag_ui_copilot_sdk import agent as agent_module

TOOLS = [
    {
        "name": "change_background",
        "description": "change it",
        "parameters": {"type": "object", "properties": {}},
    }
]
USER = {"id": "u1", "role": "user", "content": "Say hello."}
TOOL_RESULT = {"id": "t-1", "role": "tool", "toolCallId": "call-1", "content": "ok"}
RESOLVED_TRANSCRIPT = [
    USER,
    {
        "id": "a1",
        "role": "assistant",
        "toolCalls": [
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "change_background", "arguments": "{}"},
            }
        ],
    },
    TOOL_RESULT,
]


async def test_handoff_drains_an_event_queued_as_the_quiet_timer_expires(monkeypatch, caplog):
    agent = CopilotAgent(FakeClient(FRONTEND_TOOL_TURN))
    stream = agent.run(make_input(tools=TOOLS))
    assert (await anext(stream)).type == "RUN_STARTED"
    queue = agent._threads["t1"].queue
    get = queue.get

    async def get_with_last_event():
        try:
            return await get()
        except asyncio.CancelledError:
            # The producer wins the race with cancellation, but get() never consumes its event.
            queue.put_nowait({"type": "session.error", "data": {"message": "late failure"}})
            raise

    monkeypatch.setattr(queue, "get", get_with_last_event)
    events = [event async for event in stream]
    assert events[-1].type == "RUN_ERROR"
    assert events[-1].message == "SDK session failed"
    assert "late failure" in caplog.text


async def test_l1_resolved_tool_replay_after_timeout_accepts_new_user():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    first = await collect(agent, make_input(tools=TOOLS))
    assert first[-1].type == "RUN_FINISHED"
    second = await collect(agent, make_input(runId="r2", tools=TOOLS, messages=RESOLVED_TRANSCRIPT))
    assert second[-1].type == "RUN_FINISHED"
    assert [r.request_id for r in client.session.resolved] == ["req-1"]
    assert agent._threads["t1"].pending == {}

    failed_transcript = RESOLVED_TRANSCRIPT + [
        {"id": "u2", "role": "user", "content": "This turn times out."}
    ]
    old_session = client.session
    old_session._stall = True
    agent.run_timeout = 0.02
    failed = await collect(agent, make_input(runId="r3", tools=TOOLS, messages=failed_transcript))
    assert failed[-1].type == "RUN_ERROR"
    assert old_session.aborted
    assert agent._threads["t1"].session is None

    client._script = TEXT_TURN
    agent.run_timeout = 1
    recovered = await collect(
        agent,
        make_input(
            runId="r4",
            messages=failed_transcript
            + [{"id": "u3", "role": "user", "content": "Continue after the timeout."}],
        ),
    )
    assert recovered[-1].type == "RUN_FINISHED", recovered[-1]
    assert client.session is not old_session
    assert client.session.prompts == ["Continue after the timeout."]
    await agent.close()


async def test_l2_failed_run_resumes_the_same_native_session():
    signature = inspect.signature(CopilotClient.resume_session)
    signature.bind(None, "previous-session", events={"on_event": lambda event: None}, tools={})
    assert "continue_pending_work" in signature.parameters

    client = FakeClient(TEXT_TURN)
    # Create-only options must not reach the v2 resume RPC.
    create_only = {
        "cloud": None,
        "name": "chat",
        "instructions": {"refresh_custom_instructions": True, "on_demand_discovery": False},
        "filesystem": {"trust_working_directory": "user"},
    }
    agent = CopilotAgent(client, run_timeout=1, session_options=create_only)
    assert (await collect(agent, make_input()))[-1].type == "RUN_FINISHED"
    old_session = client.session
    old_session._stall = True
    agent.run_timeout = 0.02
    failed_transcript = [USER, {"id": "u2", "role": "user", "content": "Fail."}]
    assert (await collect(agent, make_input(runId="r2", messages=failed_transcript)))[
        -1
    ].type == "RUN_ERROR"

    agent.run_timeout = 1
    events = await collect(
        agent,
        make_input(
            runId="r3",
            messages=failed_transcript
            + [{"id": "u3", "role": "user", "content": "Recall our earlier conversation."}],
        ),
    )
    assert events[-1].type == "RUN_FINISHED"
    assert client.session is not old_session
    assert client.session.prompts == ["Recall our earlier conversation."]
    assert len(client.stored) == 1
    assert client.resumed == list(client.stored)
    assert not {"name", "cloud"} & client.options.keys()
    assert client.options["instructions"] == {"on_demand_discovery": False}
    assert "trust_working_directory" not in client.options["filesystem"]

    # Another agent on the same client and threadId gets its own session.
    other = CopilotAgent(client, run_timeout=1)
    assert (await collect(other, make_input(runId="r4")))[-1].type == "RUN_FINISHED"
    assert len(client.stored) == 2 and client.resumed == client.resumed[:1]
    await agent.close()
    await other.close()


async def test_s2_unresumable_session_is_deleted_and_recreated():
    client = FakeClient(TEXT_TURN)
    create_only = {"name": "chat", "filesystem": {"trust_working_directory": "session"}}
    agent = CopilotAgent(client, run_timeout=1, session_options=create_only)
    assert (await collect(agent, make_input()))[-1].type == "RUN_FINISHED"
    (session_id,) = client.stored

    async def corrupt_resume(session_id, **options):
        options["events"]["on_event"](
            FakeEvent({"id": "stale", "type": "session.idle", "data": {}})
        )
        raise RuntimeError("Session file is corrupt")

    client.resume_session = corrupt_resume
    client._script = [
        {
            "id": "r2-text",
            "type": "assistant.message",
            "data": {"messageId": "m2", "content": "Fresh start", "toolRequests": []},
        },
        {"id": "r2-idle", "type": "session.idle", "data": {}},
    ]
    # A different tool list re-opens the session, which resumes it by id.
    replay = [
        USER,
        {"id": "u2", "role": "user", "content": "Retry"},
        {"id": "a2", "role": "assistant", "content": "..."},
    ]
    failed = await collect(agent, make_input(runId="replay", tools=TOOLS, messages=replay))
    assert failed[-1].type == "RUN_ERROR" and client.deleted == []
    messages = [*replay, {"id": "u3", "role": "user", "content": "Start over"}]
    events = await collect(agent, make_input(runId="r2", tools=TOOLS, messages=messages))
    assert events[-1].type == "RUN_FINISHED", events[-1]
    assert any(event.type == "TEXT_MESSAGE_CONTENT" for event in events)
    assert client.deleted == [session_id] and client.stored == {session_id}
    assert client.session.prompts == ["Start over"]
    assert all(client.options[k] == v for k, v in create_only.items())
    await agent.close()


async def test_s4_retry_after_dispose_neither_resends_nor_loses_the_prompt(monkeypatch):
    client = FakeClient([{"id": "cancel", "type": "abort", "data": {}}])
    agent = CopilotAgent(client, run_timeout=1)
    send = FakeSession.send

    async def reject_once(self, prompt, **kwargs):
        monkeypatch.setattr(FakeSession, "send", send)
        raise RuntimeError("send failed")

    monkeypatch.setattr(FakeSession, "send", reject_once)
    assert (await collect(agent, make_input(runId="rejected")))[-1].type == "RUN_ERROR"
    assert (await collect(agent, make_input(runId="acked")))[-1].type == "RUN_ERROR"
    acked = client.session
    assert acked.prompts == ["Say hello."]

    client._script = TEXT_TURN
    replay = await collect(agent, make_input(runId="replay"))
    assert replay[-1].type == "RUN_FINISHED", replay[-1]
    assert client.session is not acked and client.session.prompts == []

    # An acknowledged replay is not a new turn, so a broken resume must not delete history.
    await agent._dispose("t1")

    async def corrupt_resume(session_id, **options):
        raise RuntimeError("Session file is corrupt")

    client.resume_session = corrupt_resume
    assert (await collect(agent, make_input(runId="corrupt")))[-1].type == "RUN_ERROR"
    assert client.deleted == []
    await agent.close()


async def test_s7_close_deletes_the_native_history_of_every_thread_it_opened():
    client = FakeClient([{"id": "cancel", "type": "abort", "data": {}}])
    agent = CopilotAgent(client, run_timeout=1)
    assert (await collect(agent, make_input(threadId="a")))[-1].type == "RUN_ERROR"
    client._script = TEXT_TURN
    # An id outside [A-Za-z0-9_-] still opens and deletes: the session id is hashed.
    assert (await collect(agent, make_input(threadId="a/b c:é")))[-1].type == "RUN_FINISHED"
    assert len(client.stored) == 2
    await agent.close()
    assert client.stored == set() and len(client.deleted) == 2
    await collect(agent, make_input(threadId="a/b c:é"))
    assert client.session.prompts == ["Say hello."]
    await agent.close()


async def test_s5_expired_interrupt_is_rejected_without_disturbing_the_live_one():
    client = FakeClient([*FRONTEND_TOOL_TURN, {"id": "cancel", "type": "abort", "data": {}}])
    agent = CopilotAgent(
        client,
        interrupts={"change_background": lambda answer, args: answer},
        run_timeout=1,
    )
    assert (await collect(agent, make_input(tools=TOOLS)))[-1].type == "RUN_ERROR"
    second = {**FRONTEND_TOOL_TURN[0], "id": "second-call"}
    second["data"] = {**second["data"], "toolCallId": "call-2", "requestId": "req-2"}
    client._script = [second]
    messages = [USER, {"id": "u2", "role": "user", "content": "Try again"}]
    turn = await collect(agent, make_input(runId="new-turn", tools=TOOLS, messages=messages))
    assert [i.id for i in turn[-1].outcome.interrupts] == ["call-2"], turn[-1]
    session = client.session

    def answer(call_id: str, run_id: str):
        resume = [{"interruptId": call_id, "status": "resolved", "payload": "ok"}]
        return make_input(runId=run_id, tools=TOOLS, messages=messages, resume=resume)

    stale = await collect(agent, answer("call-1", "stale"))
    assert stale[-1].type == "RUN_ERROR" and stale[-1].message == "Unknown or expired interrupt"
    assert not session.aborted
    unknown = await collect(agent, make_input(threadId="t2", resume=answer("x", "x").resume))
    assert unknown[-1].type == "RUN_ERROR" and "t2" not in agent._threads
    assert (await collect(agent, answer("call-2", "live")))[-1].type == "RUN_FINISHED"
    assert [request.request_id for request in session.resolved] == ["req-2"]
    # A transient disconnect retains replay protection. Closing forgets it.
    await agent._dispose("t1")
    replay = answer("call-2", "replay")
    replay.messages.append(ToolMessage(id="r2", role="tool", tool_call_id="call-2", content="ok"))
    assert (await collect(agent, replay))[-1].type == "RUN_FINISHED"
    await agent.close()
    assert (await collect(agent, replay))[-1].message == "Unknown or expired interrupt"


@pytest.mark.parametrize("mode", ["tool-replay", "resume-replay", "duplicate-results"])
async def test_l3_replayed_or_duplicate_resolution_is_a_noop(mode):
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(
        client,
        interrupts={"change_background": lambda answer, args: answer},
        run_timeout=1,
    )
    first = await collect(agent, make_input(tools=TOOLS))
    assert first[-1].type == "RUN_FINISHED"
    session = client.session
    transcript = RESOLVED_TRANSCRIPT + (
        [{**TOOL_RESULT, "id": "duplicate-answer"}] if mode == "duplicate-results" else []
    )
    second = await collect(agent, make_input(runId="r2", tools=TOOLS, messages=transcript))
    assert second[-1].type == "RUN_FINISHED", second[-1]
    third = await collect(
        agent,
        make_input(
            runId="r3",
            tools=TOOLS,
            messages=RESOLVED_TRANSCRIPT,
            **(
                {"resume": [{"interruptId": "call-1", "status": "resolved", "payload": "ok"}]}
                if mode == "resume-replay"
                else {}
            ),
        ),
    )
    assert [event.type for event in third] == ["RUN_STARTED", "RUN_FINISHED"], third[-1]
    assert [request.request_id for request in session.resolved] == ["req-1"]
    assert agent._threads["t1"].session is session
    assert not session.aborted
    assert session.prompts == ["Say hello."]
    await agent.close()


async def test_l4a_cache_evicts_least_recently_used_not_first_inserted(monkeypatch):
    monkeypatch.setattr(agent_module, "MAX_THREADS", 2)
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    for thread_id in ("a", "b"):
        assert (await collect(agent, make_input(threadId=thread_id)))[-1].type == "RUN_FINISHED"
    first_session = agent._threads["a"].session
    second_session = agent._threads["b"].session
    assert (await collect(agent, make_input(threadId="a", runId="r2")))[-1].type == "RUN_FINISHED"
    assert (await collect(agent, make_input(threadId="c")))[-1].type == "RUN_FINISHED"
    try:
        assert set(agent._threads) == {"a", "c"}
        assert len(client.deleted) == 1 and len(client.stored) == 2
        assert not first_session.aborted
        assert second_session.aborted
    finally:
        await agent.close()


@pytest.mark.parametrize("capacity", [1, 2], ids=["all-pending", "idle-victim"])
async def test_s6_eviction_spares_a_thread_awaiting_an_approval(monkeypatch, capacity):
    monkeypatch.setattr(agent_module, "MAX_THREADS", capacity)
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(
        client, interrupts={"change_background": lambda answer, args: answer}, run_timeout=1
    )
    try:
        assert (await collect(agent, make_input(threadId="a", tools=TOOLS)))[
            -1
        ].type == "RUN_FINISHED"
        approval = client.session
        client._script = TEXT_TURN
        if capacity == 1:
            refused = await collect(agent, make_input(threadId="c"))
            assert [event.type for event in refused] == ["RUN_STARTED", "RUN_ERROR"]
            assert "capacity" in refused[-1].message.lower()
            assert client.deleted == []
        else:
            for thread_id in ("b", "c"):
                events = await collect(agent, make_input(threadId=thread_id))
                assert events[-1].type == "RUN_FINISHED"
            assert set(agent._threads) == {"a", "c"}
        assert not approval.aborted
        resume = [{"interruptId": "call-1", "status": "resolved", "payload": "ok"}]
        answer = make_input(threadId="a", runId="approve", tools=TOOLS, resume=resume)
        assert (await collect(agent, answer))[-1].type == "RUN_FINISHED"
        assert [request.request_id for request in approval.resolved] == ["req-1"]
        if capacity == 1:
            assert (await collect(agent, make_input(threadId="c")))[-1].type == "RUN_FINISHED"
            assert len(client.deleted) == 1
    finally:
        await agent.close()


@pytest.mark.parametrize("capacity", [1, 2], ids=["all-busy", "idle-victim"])
async def test_l4b_cache_never_evicts_an_inflight_session(monkeypatch, capacity):
    monkeypatch.setattr(agent_module, "MAX_THREADS", capacity)
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    active = agent.run(make_input(threadId="a"))
    assert (await anext(active)).type == "RUN_STARTED"
    assert (await anext(active)).type == "TEXT_MESSAGE_START"
    active_session = client.session
    try:
        if capacity == 2:
            await collect(agent, make_input(threadId="b"))
            idle_session = client.session
        if capacity == 1:
            attempted = await collect(agent, make_input(threadId="c"))
            assert [e.type for e in attempted] == ["RUN_STARTED", "RUN_ERROR"]
            assert "capacity" in attempted[-1].message.lower()
            assert set(agent._threads) == {"a"}
        else:
            attempted = await collect(agent, make_input(threadId="c"))
            assert attempted[-1].type == "RUN_FINISHED"
            assert idle_session.aborted
            assert set(agent._threads) == {"a", "c"}
        assert not active_session.aborted
        assert agent._threads["a"].session is active_session
        assert [e async for e in active][-1].type == "RUN_FINISHED"
    finally:
        await active.aclose()
        await agent.close()


async def test_l4c_double_submit_at_capacity_opens_one_session_and_evicts_one(monkeypatch):
    monkeypatch.setattr(agent_module, "MAX_THREADS", 2)
    script = list(TEXT_TURN)
    client = FakeClient(script)
    agent = CopilotAgent(client, run_timeout=1)
    for thread_id in ("a", "b"):
        await collect(agent, make_input(threadId=thread_id))
    idle = [agent._threads[thread_id].session for thread_id in ("a", "b")]
    script.clear()  # the new thread's run stays in flight until it is resolved below
    opened = []
    open_session = client._open

    def count_open(options):
        opened.append(open_session(options))
        return opened[-1]

    client._open = count_open
    runs = [
        asyncio.create_task(collect(agent, make_input(threadId="x", runId=run_id)))
        for run_id in ("r1", "r2")
    ]
    try:
        done, _ = await asyncio.wait(runs, return_when=asyncio.FIRST_COMPLETED)
        assert done.pop().result()[-1].message == "Thread already has an active run"
        assert [session.aborted for session in idle].count(True) == 1
        assert len(agent._threads) == 2
        for payload in TEXT_TURN:
            opened[0].emit(payload)
        assert "RUN_FINISHED" in [events[-1].type for events in await asyncio.gather(*runs)]
        assert len(opened) == 1
    finally:
        await agent.close()


async def test_l4d_retrying_the_eviction_victim_is_refused_until_it_is_closed(monkeypatch):
    monkeypatch.setattr(agent_module, "MAX_THREADS", 1)
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    await collect(agent, make_input(threadId="a"))
    victim = client.session
    retry = make_input(
        threadId="a", runId="r2", messages=[{"id": "u2", "role": "user", "content": "Again"}]
    )
    try:
        evicting, retried = await asyncio.gather(
            collect(agent, make_input(threadId="b")), collect(agent, retry)
        )
        assert retried[-1].message == "Thread already has an active run"
        assert victim.aborted
        assert victim.prompts == ["Say hello."]
        assert evicting[-1].type == "RUN_FINISHED"
    finally:
        await agent.close()


@pytest.mark.parametrize("stop", ["close", "cancel"])
@pytest.mark.parametrize("yield_count", [1, 2], ids=["run-started", "predict-state"])
async def test_l5_early_generator_exit_releases_thread(stop, yield_count):
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(
        client,
        predict_state=[{"state_key": "theme", "tool": "paint", "tool_argument": "color"}],
        run_timeout=1,
    )
    await collect(agent, make_input())
    old_thread = agent._threads["t1"]
    stream = agent.run(make_input(runId="r2"))
    try:
        for _ in range(yield_count):
            event = await anext(stream)
        assert event.type == ("RUN_STARTED" if yield_count == 1 else "CUSTOM")
        if stop == "close":
            await stream.aclose()
        else:
            with pytest.raises(asyncio.CancelledError):
                await stream.athrow(asyncio.CancelledError())
        next_run = await collect(
            agent,
            make_input(
                runId="r3",
                messages=[USER, {"id": "u2", "role": "user", "content": "Try again."}],
            ),
        )
        assert agent._threads["t1"] is not old_thread
        assert old_thread.session.aborted
        assert next_run[0].type == "RUN_STARTED"
        assert next_run[-1].type == "RUN_FINISHED"
    finally:
        await stream.aclose()
        await agent.close()


async def test_l5_overlapping_run_is_refused_without_disturbing_the_active_run():
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    active = agent.run(make_input())
    assert (await anext(active)).type == "RUN_STARTED"
    try:
        refused = await collect(agent, make_input(runId="overlap"))
        assert [e.type for e in refused] == ["RUN_STARTED", "RUN_ERROR"]
        assert refused[-1].message == "Thread already has an active run"
        assert agent._threads["t1"].busy
        assert [e async for e in active][-1].type == "RUN_FINISHED"
        assert not client.session.aborted
    finally:
        await active.aclose()
        await agent.close()


async def test_tools_changing_between_turns_reach_the_session():
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    assert (await collect(agent, make_input()))[-1].type == "RUN_FINISHED"
    assert client.options["tools"]["definitions"] == []
    second = [
        {"id": "u1", "role": "user", "content": "Say hello."},
        {"id": "u2", "role": "user", "content": "Now change the background."},
    ]
    events = await collect(agent, make_input(runId="r2", tools=TOOLS, messages=second))
    assert events[-1].type == "RUN_FINISHED"
    assert [t.name for t in client.options["tools"]["definitions"]] == ["change_background"]
    assert client.session.prompts == ["Now change the background."]
    # Same tools again: the live session is kept.
    live = client.session
    third = second + [{"id": "u3", "role": "user", "content": "Again."}]
    await collect(agent, make_input(runId="r3", tools=TOOLS, messages=third))
    assert client.session is live
    # The input that opened the session, mutated in place and re-sent, still re-opens.
    reused = make_input(
        runId="r4", tools=TOOLS, messages=[{"id": "u9", "role": "user", "content": "Hi."}]
    )
    other = CopilotAgent(client, run_timeout=1)
    await collect(other, reused)
    opened = client.session
    reused.tools.append(reused.tools[0].model_copy(update={"name": "other_tool"}))
    reused.messages.append(make_input().messages[0].model_copy(update={"id": "u10"}))
    await collect(other, reused)
    assert client.session is not opened
    await other.close()
    await agent.close()


@pytest.mark.parametrize(
    ("detach", "message"),
    [("stall", "Run timed out"), ("fail", "SDK session failed")],
)
async def test_reopen_fails_the_run_when_the_old_session_does_not_detach(detach, message):
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=0.05)
    await collect(agent, make_input())

    async def disconnect() -> None:
        if detach == "fail":
            raise RuntimeError("detach failed")
        await asyncio.sleep(0.2)

    client.session.disconnect = disconnect
    second = [{"id": "u2", "role": "user", "content": "Now change the background."}]
    events = await collect(agent, make_input(runId="r2", tools=TOOLS, messages=second))
    assert events[-1].type == "RUN_ERROR" and events[-1].message == message
    assert client.resumed == []
    await agent.close()


@pytest.mark.parametrize("name", ["change_background", ""])
async def test_duplicate_tool_names_fail_before_resume_recovery_can_delete_the_history(name):
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    await collect(agent, make_input())
    second = [{"id": "u2", "role": "user", "content": "Now change the background."}]
    tools = [{**TOOLS[0], "name": name}] * 2
    events = await collect(agent, make_input(runId="r2", tools=tools, messages=second))
    assert events[-1].type == "RUN_ERROR"
    assert events[-1].message == "SDK session failed"
    assert client.resumed == [] and client.deleted == [] and len(client.stored) == 1
    await agent.close()


async def test_thread_stays_reserved_until_failed_session_is_disconnected():
    client = FakeClient(TEXT_TURN, stall=True)
    closing = asyncio.Event()
    create = client.create_session

    async def slow_abort() -> None:
        closing.set()
        await asyncio.sleep(0.1)

    async def create_with_slow_abort(**options):
        session = await create(**options)
        session.abort = slow_abort
        return session

    client.create_session = create_with_slow_abort
    agent = CopilotAgent(client, run_timeout=0.02)
    first = asyncio.create_task(collect(agent, make_input()))
    await asyncio.wait_for(closing.wait(), 5)  # A cleanup regression fails, not hangs.
    # A retry during teardown must not resume the session that is being closed.
    retry = await collect(agent, make_input(runId="r2"))
    assert retry[-1].type == "RUN_ERROR"
    assert retry[-1].message == "Thread already has an active run"
    assert client.resumed == []
    assert (await first)[-1].type == "RUN_ERROR"
    await agent.close()


async def test_close_during_a_run_keeps_the_thread_reserved_until_disconnected():
    client = FakeClient(TEXT_TURN, stall=True)
    detach = asyncio.Event()
    create = client.create_session

    async def create_with_gated_disconnect(**options):
        session = await create(**options)
        session.disconnect = detach.wait
        return session

    client.create_session = create_with_gated_disconnect
    agent = CopilotAgent(client, run_timeout=0.02)
    first = asyncio.create_task(collect(agent, make_input()))
    while client.session is None:
        await asyncio.sleep(0)
    closing = asyncio.create_task(agent.close())
    await asyncio.sleep(0.1)  # the run times out and its finally runs while close() is detaching
    retry = await collect(agent, make_input(runId="r2"))
    assert retry[-1].message == "Thread already has an active run"
    detach.set()
    await closing
    assert (await first)[-1].type == "RUN_ERROR"


async def test_cancelled_teardown_still_releases_the_thread():
    client = FakeClient(TEXT_TURN, stall=True)
    closing = asyncio.Event()
    create = client.create_session

    async def slow_abort() -> None:
        closing.set()
        await asyncio.sleep(0.05)

    async def create_with_slow_abort(**options):
        session = await create(**options)
        session.abort = slow_abort
        return session

    client.create_session = create_with_slow_abort
    agent = CopilotAgent(client, run_timeout=0.02)
    first = asyncio.create_task(collect(agent, make_input()))
    await asyncio.wait_for(closing.wait(), 5)  # A cleanup regression fails, not hangs.
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    await asyncio.sleep(0.1)
    # Cancelling the caller mid-teardown must not leave the thread reserved forever.
    assert not agent._threads["t1"].busy and agent._threads["t1"].session is None
