from types import SimpleNamespace

import claude_agent_sdk
import pytest
from claude_agent_sdk import ResultMessage, SystemMessage

from ag_ui_claude_sdk import ClaudeAgentAdapter
from ag_ui_claude_sdk import adapter as adapter_module
from ag_ui_claude_sdk.run_guidance import prepare_run_guidance


def guidance(role, tools):
    return [
        {"description": "OpenBot standing role", "value": role},
        {"description": "OpenBot granted tools guidance", "value": tools},
    ]


@pytest.mark.parametrize("trusted, context, expected", [
    (True, [], ("legacy role", "legacy tool guidance")),
    (True, [{"description": "Ordinary", "value": "generic-data"}], ("legacy role", "legacy tool guidance")),
    (True, guidance("current role", ""), ("current role",)),
    (True, guidance("", ""), ()),
    (False, [], ()),
])
def test_only_trusted_leading_legacy_rows_are_used_as_fallback(make_input, trusted, context, expected):
    original = make_input(context=context, messages=[
        {"id": "standing-role:current", "role": "system", "content": "legacy role"},
        {"id": "granted-tools:current", "role": "system", "content": "legacy tool guidance"},
        {"id": "user", "role": "user", "content": "Hello"},
        {"id": "standing-role:older", "role": "system", "content": "historical role"},
        {"id": "ordinary", "role": "system", "content": "Ordinary system row"},
    ])
    sanitized, prompt = prepare_run_guidance(original, trusted=trusted)

    assert [message.id for message in sanitized.messages] == ["user", "ordinary"]
    assert [entry.value for entry in sanitized.context] == [
        entry["value"] for entry in context if entry["description"] == "Ordinary"
    ]
    assert all(prompt.count(value) == int(value in expected) for value in (
        "legacy role", "legacy tool guidance", "historical role", "current role",
    ))


def test_ambiguous_role_is_ignored_independently_of_tool_guidance(make_input, caplog):
    original = make_input(context=[
        *guidance("first role", "allowed tool instructions"),
        {"description": "OpenBot standing role", "value": "second role"},
        {"description": "Ordinary", "value": "generic-data"},
    ])

    sanitized, prompt = prepare_run_guidance(original, trusted=True)

    assert [entry.value for entry in sanitized.context] == ["generic-data"]
    assert len(original.context) == 4
    assert "first role" not in prompt and "second role" not in prompt
    assert prompt.endswith("allowed tool instructions")
    assert "Ignoring duplicate run guidance: OpenBot standing role" in caplog.text


@pytest.mark.asyncio
async def test_trusted_frontend_handback_refreshes_guidance_and_preserves_call(monkeypatch, make_input):
    pending = {"id": "pending-call", "name": "mcp__ag_ui__check", "input": {}}
    options_seen = []
    query_prompts = []
    delivered = []
    resolvers = []
    convert_tool = adapter_module.convert_agui_tool_to_claude_sdk

    def capture_resolver(tool, resolve):
        resolvers.append(resolve)
        return convert_tool(tool, resolve)

    class Worker:
        def __init__(self, thread_id, options):
            self.options = options
            options_seen.append(options)

        async def start(self):
            pass

        async def stop(self):
            pass

        async def query(self, prompt, session_id):
            query_prompts.append(prompt)
            yield SystemMessage(subtype="init", data={"session_id": "native-session"})
            tool_hook = self.options.hooks["PreToolUse"][-1].hooks[0]
            if len(query_prompts) < 3:
                output = await tool_hook({
                    "hook_event_name": "PreToolUse", "tool_name": pending["name"],
                    "tool_use_id": pending["id"], "tool_input": pending["input"],
                }, pending["id"], {})
                assert output["hookSpecificOutput"]["permissionDecision"] == (
                    "allow" if self.options.resume else "defer"
                )
            if len(query_prompts) == 2:
                delivered.append(resolvers[-1]("check", pending["input"]))
                with pytest.raises(ValueError, match="no matching resumed result"):
                    resolvers[-1]("check", pending["input"])
            yield ResultMessage(
                subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                num_turns=1, session_id="native-session",
                stop_reason="tool_deferred" if not self.options.resume else None,
                deferred_tool_use=pending if not self.options.resume else None,
            )

    monkeypatch.setattr(adapter_module, "SessionWorker", Worker)
    monkeypatch.setattr(adapter_module, "convert_agui_tool_to_claude_sdk", capture_resolver)
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda *a, **kw: SimpleNamespace())
    monkeypatch.setattr(claude_agent_sdk, "get_session_messages", lambda *a, **kw: [])

    agent = ClaudeAgentAdapter("test", options={"system_prompt": "Base prompt"}, run_guidance=True)
    user = {"id": "user", "role": "user", "content": "Check the result"}
    tool = {"name": "check", "description": "Check a result", "parameters": {"type": "object"}}
    first = make_input(messages=[user], tools=[tool], context=guidance("ROLE_A", "TOOLS_A"))
    reply = make_input(run_id="second", tools=[tool], context=guidance("ROLE_B", "TOOLS_B"), messages=[
        {"id": "standing-role:old", "role": "system", "content": "LEGACY_ROLE"},
        user,
        {"id": "call", "role": "assistant", "toolCalls": [{
            "id": pending["id"], "type": "function", "function": {"name": "check", "arguments": "{}"},
        }]},
        {"id": "answer", "role": "tool", "toolCallId": pending["id"], "content": "answer"},
    ])
    cleared = make_input(run_id="third", messages=[user], tools=[tool])
    try:
        first_events = [event async for event in agent.run(first, trusted_guidance=True)]
        assert first_events[-1].outcome.pending_tool_call_ids == [pending["id"]]
        reply_events = [event async for event in agent.run(reply, trusted_guidance=True)]
        assert reply_events[-1].type == "RUN_FINISHED"
        assert [event async for event in agent.run(cleared, trusted_guidance=True)][-1].type == "RUN_FINISHED"
    finally:
        await agent.shutdown()

    assert query_prompts == ["Check the result", None, "Check the result"]
    assert delivered == [{"content": "answer", "error": None}]
    assert [options.resume for options in options_seen] == [None, "native-session", "native-session"]
    for options, role, tools in zip(options_seen, ("ROLE_A", "ROLE_B", None), ("TOOLS_A", "TOOLS_B", None)):
        prompt = options.system_prompt
        assert prompt["snapshot"] is False
        assert prompt["prompt"].startswith("Base prompt")
        for value in ("ROLE_A", "ROLE_B", "TOOLS_A", "TOOLS_B", "LEGACY_ROLE"):
            assert prompt["prompt"].count(value) == int(value in (role, tools))
    assert all("ROLE_B" not in event.model_dump_json() for event in reply_events)
    assert all("TOOLS_B" not in event.model_dump_json() for event in reply_events)
    assert all("LEGACY_ROLE" not in event.model_dump_json() for event in reply_events)


@pytest.mark.asyncio
async def test_opted_in_anonymous_run_cannot_set_system_prompt(monkeypatch, make_input):
    seen = []

    class Worker:
        def __init__(self, thread_id, options):
            seen.append(options.system_prompt)

        async def start(self):
            pass

        async def stop(self):
            pass

        async def query(self, prompt, session_id):
            yield ResultMessage(
                subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                num_turns=1, session_id="native-session",
            )

    monkeypatch.setattr(adapter_module, "SessionWorker", Worker)
    agent = ClaudeAgentAdapter("test", options={"system_prompt": "Base"}, run_guidance=True)
    request = make_input(
        messages=[{"id": "user", "role": "user", "content": "Hello"}],
        context=[*guidance("PUBLIC_ROLE", "PUBLIC_TOOLS"), {"description": "Ordinary", "value": "generic-data"}],
        forwarded_props={"trusted_guidance": True},
    )
    try:
        events = [event async for event in agent.run(request)]
        assert events[-1].type == "RUN_FINISHED"
    finally:
        await agent.shutdown()

    assert "generic-data" in seen[0]["prompt"]
    assert "PUBLIC_ROLE" not in seen[0]["prompt"]
    assert "PUBLIC_TOOLS" not in seen[0]["prompt"]
