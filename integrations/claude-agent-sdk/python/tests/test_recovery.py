"""Restart controls use saved SDK identities. Native transcript history only verifies
results the client resubmits; it never infers a pending call or a decision."""
from copy import deepcopy
import json
from types import SimpleNamespace
import pytest
from ag_ui.core import ToolMessage
from ag_ui_claude_sdk.recovery import RecoveryRun, SessionBinding, clear_stale_children, historical_tool_results
from claude_agent_sdk import get_session_messages_from_store

# Shared fixture: always pass a deepcopy so no test can mutate it for later tests.
PENDING = {'id': 'call-original', 'name': 'Bash', 'input': {'command': 'echo test'}}

def pending_call(**updates):
    return {**deepcopy(PENDING), **updates}

def request(behavior=None, call_id='call-original'):
    return SimpleNamespace(resume=[] if behavior is None else [SimpleNamespace(
        interrupt_id=call_id, status='resolved', payload={'behavior': behavior})])

def new_user_turn():
    from ag_ui.core import UserMessage
    return SimpleNamespace(resume=[], messages=[UserMessage(id='next', role='user', content='new user turn')])

def event(reason=None, pending=None, error=False):
    return SimpleNamespace(stop_reason=reason, deferred_tool_use=pending, is_error=error)

def hook_input(**updates):
    return {'hook_event_name': 'PreToolUse', 'tool_use_id': PENDING['id'],
            'tool_name': PENDING['name'], 'tool_input': deepcopy(PENDING['input']), **updates}

@pytest.mark.asyncio
@pytest.mark.parametrize('behavior', ['allow', 'deny'])
async def test_restart_replays_original_call_and_clears_only_after_completion(behavior):
    first = RecoveryRun(None, request())
    first.observe('native-uuid', 'original-environment', event('tool_deferred', deepcopy(PENDING)))
    saved = deepcopy(first.binding)
    second = RecoveryRun(saved, request(behavior))
    output = await second.hook(hook_input(), PENDING['id'], {})
    assert output['hookSpecificOutput']['permissionDecision'] == behavior
    assert saved.pending['id'] == PENDING['id']
    second.observe('native-uuid', 'original-environment', event())
    assert saved.pending is None
    assert saved.session_id == 'native-uuid'
    assert await second.hook(hook_input(), PENDING['id'], {}) == {}
    with pytest.raises(ValueError, match='No saved SDK deferral'):
        RecoveryRun(deepcopy(saved), request(behavior))

@pytest.mark.asyncio
async def test_unanswered_deferral_remains_actionable_after_restart():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), request())
    assert run.awaiting_decision
    assert run.interrupts[0]['id'] == PENDING['id']
    assert (await run.hook(hook_input(), PENDING['id'], {}))['hookSpecificOutput']['permissionDecision'] == 'defer'

@pytest.mark.asyncio
async def test_mismatch_and_missing_tool_do_not_consume_approval():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), request('allow'))
    output = await run.hook(hook_input(tool_input={'command': 'different'}), PENDING['id'], {})
    assert output['hookSpecificOutput']['permissionDecision'] == 'deny'
    with pytest.raises(ValueError, match='does not match'):
        run.observe('native', 'profile', event())
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), request('allow'))
    with pytest.raises(ValueError, match='unavailable'):
        run.observe('native', 'profile', event('tool_deferred_unavailable', deepcopy(PENDING), True))
    assert run.binding.pending == PENDING
    with pytest.raises(ValueError, match='UUID'):
        run.observe('replacement', 'profile')


def test_callback_history_and_parallel_approvals_are_not_recoverable():
    with pytest.raises(ValueError, match='No saved SDK deferral'):
        RecoveryRun(SessionBinding('native', 'profile'), request('allow'))
    multiple = request('allow')
    multiple.resume *= 2
    with pytest.raises(ValueError, match='one tool call'):
        RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), multiple)

@pytest.mark.asyncio
@pytest.mark.parametrize('behavior', ['allow', 'deny'])
@pytest.mark.parametrize('run_guidance', [False, True])
async def test_adapter_restart_restores_profile_original_uuid_and_decision(monkeypatch, behavior, run_guidance):
    from ag_ui.core import RunAgentInput
    from claude_agent_sdk import ResultMessage, SystemMessage
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    class Store:
        value = None
        async def load(self, thread):
            return deepcopy(self.value)
        async def save(self, thread, binding):
            self.value = deepcopy(binding)
    store = Store()
    options_seen = []
    decisions = []
    class Worker:
        def __init__(self, thread, options):
            self.options = options
            options_seen.append(options)
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            yield SystemMessage(subtype='init', data={'session_id': 'native-uuid'})
            if self.options.resume:
                assert prompt is None
                response = await self.options.hooks['PreToolUse'][-1].hooks[0](hook_input(), PENDING['id'], {})
                decisions.append(response['hookSpecificOutput']['permissionDecision'])
            yield ResultMessage(subtype='success', duration_ms=1, duration_api_ms=1,
                                is_error=False, num_turns=1, session_id='native-uuid',
                                stop_reason=None if self.options.resume else 'tool_deferred',
                                deferred_tool_use=None if self.options.resume else deepcopy(PENDING))
    monkeypatch.setattr(module, 'SessionWorker', Worker)
    monkeypatch.setattr(claude_agent_sdk, 'get_session_info', lambda *a, **k: SimpleNamespace(session_id='native-uuid'))
    profiles = []
    async def resolve(profile):
        profiles.append(profile)
        return {'cwd': '/original-project', 'permission_mode': 'default', 'system_prompt': 'Profile prompt'}
    def adapter():
        return ClaudeAgentAdapter('test', session_binding_store=store, resolve_profile=resolve,
                                  execution_profile='original-profile', run_guidance=run_guidance)
    def run_input(resume=None):
        context = [{'description': 'OpenBot standing role', 'value': 'Resumed role' if resume else 'Initial role'}] if run_guidance else []
        return RunAgentInput(thread_id='public-thread', run_id='run', messages=[], tools=[], context=context, state={}, forwarded_props={}, resume=resume)
    first = adapter()
    events = [e async for e in first.run(run_input(), trusted_guidance=run_guidance)]
    assert events[-1].outcome.type == 'interrupt'
    assert events[-1].outcome.interrupts[0].id == PENDING['id']
    await first.shutdown()
    second = adapter()
    resumed = run_input([{'interruptId': PENDING['id'], 'status': 'resolved', 'payload': {'behavior': behavior}}])
    events = [e async for e in second.run(resumed, trusted_guidance=run_guidance)]
    assert events[-1].type == 'RUN_FINISHED'
    assert options_seen[1].resume == 'native-uuid'
    assert options_seen[1].fork_session is False
    assert options_seen[1].cwd == '/original-project'
    if run_guidance:
        prompt = options_seen[1].system_prompt
        assert prompt['snapshot'] is False
        assert prompt['prompt'].startswith('Profile prompt')
        assert prompt['prompt'].count('Resumed role') == 1
        assert 'Initial role' not in prompt['prompt']
    assert decisions == [behavior]
    assert store.value.pending is None
    assert profiles == ['original-profile', 'original-profile']
    await second.shutdown()

@pytest.mark.asyncio
async def test_completed_tool_stays_completed_when_model_later_fails():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), request('allow'))
    await run.hook(hook_input(), PENDING['id'], {})
    assert run.observe_tool_result(PENDING['id'])
    run.observe('native', 'profile', event(error=True))
    assert run.binding.pending is None

@pytest.mark.parametrize("as_options", [False, True])
@pytest.mark.parametrize("allowed", [[], ["Read"]])
def test_profile_preserves_run_context_and_generated_permissions(make_input, as_options, allowed):
    from claude_agent_sdk import ClaudeAgentOptions
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    profile = {"system_prompt": "Trusted profile instructions", "allowed_tools": allowed}
    if as_options:
        profile = ClaudeAgentOptions(**profile)
    inp = make_input(state={"count": 42}, context=[{"description": "Current context", "value": "context-value"}], tools=[{"name": "confirm", "description": "Confirm", "parameters": {"type": "object"}}])
    options = ClaudeAgentAdapter("test").build_options(inp, profile_options=profile)
    assert "Trusted profile instructions" in options.system_prompt
    assert "42" in options.system_prompt
    assert "context-value" in options.system_prompt
    assert set(options.allowed_tools) == {*allowed, "mcp__ag_ui__confirm", "mcp__ag_ui__ag_ui_update_state"}

@pytest.mark.asyncio
async def test_default_frontend_run_defers_and_retains_local_binding(monkeypatch, make_input):
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    from claude_agent_sdk import SystemMessage, ResultMessage
    import ag_ui_claude_sdk.adapter as module
    pending = {"id": "frontend-call", "name": "mcp__ag_ui__confirm", "input": {}}
    calls = []
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            calls.append(prompt)
            decision = await self.options.hooks["PreToolUse"][-1].hooks[0](
                {"hook_event_name": "PreToolUse", "tool_name": pending["name"], "tool_use_id": pending["id"], "tool_input": {}}, pending["id"], {})
            assert decision["hookSpecificOutput"]["permissionDecision"] == "defer"
            yield SystemMessage(subtype="init", data={"session_id": "native"})
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                                num_turns=1, session_id="native", stop_reason="tool_deferred", deferred_tool_use=pending)
    monkeypatch.setattr(module, "SessionWorker", Worker)
    adapter = ClaudeAgentAdapter("test")
    inp = make_input(messages=[{"id":"user","role":"user","content":"Confirm"}], tools=[{"name":"confirm","description":"Confirm","parameters":{"type":"object"}}])
    events = [e async for e in adapter.run(inp)]
    assert events[-1].type == "RUN_FINISHED"
    assert events[-1].outcome.pending_tool_call_ids == [pending["id"]]
    assert len(calls) == 1
    assert adapter._memory_bindings[inp.thread_id].pending == pending
    await adapter.clear_session(inp.thread_id)
    assert not adapter._memory_bindings
    await adapter.shutdown()

@pytest.mark.asyncio
@pytest.mark.parametrize("eviction", ["ttl", "capacity"])
async def test_local_frontend_bindings_are_bounded(eviction):
    from datetime import datetime, timedelta
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    adapter = ClaudeAgentAdapter("test", max_workers=1, worker_ttl_seconds=60)
    await adapter._save_binding("old", SessionBinding("old-native", "default"))
    if eviction == "ttl":
        adapter._binding_last_used["old"] = datetime.now() - timedelta(seconds=61)
    else:
        await adapter._save_binding("new", SessionBinding("new-native", "default"))
    adapter._evict_memory_bindings()
    assert "old" not in adapter._memory_bindings
    assert len(adapter._memory_bindings) <= 1
    await adapter.shutdown()

@pytest.mark.asyncio
@pytest.mark.parametrize("new_input", [False, True])
async def test_new_user_input_survives_recovery_once_in_order(monkeypatch, make_input, new_input):
    from claude_agent_sdk import ResultMessage
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    calls = []
    class Store:
        async def load(self, thread): return SessionBinding("native-uuid", "profile", deepcopy(PENDING))
        async def save(self, thread, binding): pass
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            calls.append(prompt)
            if len(calls) == 1:
                assert prompt is None
                await self.options.hooks["PreToolUse"][-1].hooks[0](hook_input(), PENDING["id"], {})
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="native-uuid")
    monkeypatch.setattr(module, "SessionWorker", Worker)
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda *a, **kw: SimpleNamespace(session_id="native-uuid"))
    async def profile_options(profile): return {}
    adapter = ClaudeAgentAdapter("test", session_binding_store=Store(), resolve_profile=profile_options, execution_profile="profile")
    messages = [{"id": "old", "role": "user", "content": "Old instruction"},
                {"id": "call", "role": "assistant", "toolCalls": [{"id": PENDING["id"], "type": "function", "function": {"name": "Bash", "arguments": "{}"}}]}]
    if new_input: messages.append({"id": "new", "role": "user", "content": "New instruction"})
    inp = make_input(messages=messages)
    from ag_ui.core import RunAgentInput
    inp = RunAgentInput.model_validate({**inp.model_dump(), "resume": [dict(interruptId=PENDING["id"], status="resolved", payload={"behavior": "allow"})]})
    events = [e async for e in adapter.run(inp)]
    assert events[-1].type == "RUN_FINISHED"
    assert calls == ([None, "New instruction"] if new_input else [None])
    await adapter.shutdown()

def test_recovery_preserves_users_before_and_after_tool_result(make_input):
    from ag_ui_claude_sdk.utils import recovery_user_messages
    inp = make_input(messages=[
        {"id": "old", "role": "user", "content": "Old"},
        {"id": "call", "role": "assistant", "toolCalls": [{"id": "native", "type": "function", "function": {"name": "render", "arguments": "{}"}}]},
        {"id": "new-1", "role": "user", "content": "First"},
        {"id": "result", "role": "tool", "toolCallId": "native", "content": "Rendered"},
        {"id": "new-2", "role": "user", "content": [{"type": "text", "text": "Second"}]},
    ])
    assert [message.id for message in recovery_user_messages(inp, "native")] == ["new-1", "new-2"]

@pytest.mark.asyncio
async def test_failed_queued_user_turn_stops_later_prompts():
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    from claude_agent_sdk import ResultMessage
    adapter = ClaudeAgentAdapter("test")
    recovery = RecoveryRun(None, request())
    calls = []
    def result(error=False):
        return ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=error, num_turns=1, session_id="native")
    async def initial(): yield result()
    class Worker:
        async def query(self, prompt, session_id):
            calls.append(prompt)
            yield result(True)
    events = [e async for e in adapter._resume_with_user_input(Worker(), initial(), recovery, "thread", "profile", ["First", "Second"])]
    assert calls == ["First"]
    assert events[-1].is_error
    await adapter.shutdown()

@pytest.mark.asyncio
async def test_middleware_error_metadata_survives_restart(make_input):
    pending = {"id": "mcp-call", "name": "mcp__ag_ui__draw", "input": {}}
    inp = make_input(messages=[{"id": "result", "role": "tool", "toolCallId": pending["id"], "content": "original MCP error", "metadata": {"ag-ui:tool-result": {"error": ""}}}])
    run = RecoveryRun(SessionBinding("native", "profile", pending), inp)
    await run.hook({"hook_event_name": "PreToolUse", "tool_use_id": pending["id"], "tool_name": pending["name"], "tool_input": {}}, pending["id"], {})
    assert run.resolve_frontend_result("draw", {}) == {"content": "original MCP error", "error": ""}
    with pytest.raises(ValueError, match="no matching resumed result"):
        run.resolve_frontend_result("draw", {})

@pytest.mark.asyncio
async def test_only_the_replayed_client_call_gets_past_an_ask_rule(make_input):
    pending = {"id": "mcp-call", "name": "mcp__ag_ui__draw", "input": {"shape": "circle"}}
    inp = make_input(messages=[{"id": "result", "role": "tool", "toolCallId": pending["id"], "content": "Drawn"}],
                     tools=[{"name": "draw", "description": "Draws", "parameters": {"type": "object"}}])
    run = RecoveryRun(SessionBinding("native", "profile", pending), inp)
    asks = {"hook_event_name": "PermissionRequest", "tool_name": pending["name"], "tool_input": {"shape": "circle"}}
    allowed = {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}
    # Not before the PreToolUse hook has matched the call to the saved one.
    assert await run.permission_hook(asks, pending["id"], {}) == {}
    await run.hook({**asks, "hook_event_name": "PreToolUse", "tool_use_id": pending["id"]}, pending["id"], {})
    assert await run.permission_hook(asks, "another-call", {}) == {}
    assert await run.permission_hook({**asks, "tool_input": {"shape": "square"}}, pending["id"], {}) == {}
    assert await run.permission_hook({**asks, "tool_name": "Bash"}, pending["id"], {}) == {}
    assert await run.permission_hook(asks, pending["id"], {}) == allowed
    run.resolve_frontend_result("draw", {"shape": "circle"})
    # Nor once the client's result is handed over: the same call made again is a new one.
    assert await run.permission_hook(asks, pending["id"], {}) == {}

@pytest.mark.asyncio
@pytest.mark.parametrize("name, client_tool", [
    ("openbot_download_attachment", True), ("ag_ui_update_state", True), ("hosts_own", False),
])
async def test_an_ask_rule_holds_where_the_replay_could_run_a_tool_that_is_not_the_clients(name, client_tool):
    # The adapter's own tools, and one of a host's server named ag_ui that defer_tools lists.
    call = {"name": f"mcp__ag_ui__{name}", "input": {"shape": "circle"}}
    pending = {**deepcopy(PENDING), **call}
    result = SimpleNamespace(id="result", role="tool", tool_call_id=pending["id"], content="done", error=None)
    value = request()
    value.messages = [result]
    tools = [{"name": name, "description": "", "parameters": {}}] if client_tool else []
    run = RecoveryRun(SessionBinding("native", "original", pending, frontend_tools=tools), value, defer_tools=[call["name"]])
    asks = {"hook_event_name": "PermissionRequest", "tool_name": call["name"], "tool_input": call["input"]}
    await run.hook({**asks, "hook_event_name": "PreToolUse", "tool_use_id": pending["id"]}, pending["id"], {})
    assert run.consumed
    assert await run.permission_hook(asks, pending["id"], {}) == {}


def mixed_request(behavior=None):
    result = SimpleNamespace(id='state-call-result', role='tool', tool_call_id='state-call',
                             content='State updated successfully', error=None)
    value = request(behavior)
    value.messages = [SimpleNamespace(role='assistant'), result]
    value.state = {'todos': [{'title': 'Persist across reload'}]}
    return value, result


@pytest.mark.asyncio
@pytest.mark.parametrize('behavior', ['allow', 'deny'])
async def test_native_decision_with_verified_historical_state_result(behavior):
    value, historical = mixed_request(behavior)
    before = deepcopy(value)
    run = RecoveryRun(SessionBinding('native', 'original', deepcopy(PENDING)), value,
                      historical_results=[historical])
    output = await run.hook(hook_input(), PENDING['id'], {})
    assert output['hookSpecificOutput']['permissionDecision'] == behavior
    assert run.observe_tool_result(PENDING['id'])
    assert not run.observe_tool_result(PENDING['id'])
    run.observe('native', 'original', event(error=True))
    assert run.binding.pending is None
    assert run.binding.session_id == 'native'
    assert value == before
    reloaded, _ = mixed_request()
    assert not RecoveryRun(deepcopy(run.binding), reloaded, historical_results=[historical]).awaiting_decision
    with pytest.raises(ValueError, match='No saved SDK deferral'):
        RecoveryRun(deepcopy(run.binding), value, historical_results=[historical])


def test_mixed_history_rejects_unverified_changed_duplicate_conflicting_and_wrong_id():
    binding = SessionBinding('native', 'original', deepcopy(PENDING))
    for change in ({}, {'content': 'changed'}, {'error': 'changed'}):
        value, historical = mixed_request('allow')
        trusted = deepcopy(historical)
        vars(historical).update(change)
        with pytest.raises(ValueError, match='No saved SDK deferral'):
            RecoveryRun(binding, value, historical_results=[trusted] if change else [])
    value, historical = mixed_request('allow')
    value.messages.append(deepcopy(historical))
    with pytest.raises(ValueError, match='Multiple results'):
        RecoveryRun(binding, value, historical_results=[historical])
    value, historical = mixed_request('allow')
    conflicting = deepcopy(historical)
    conflicting.tool_call_id = PENDING['id']
    value.messages.append(conflicting)
    with pytest.raises(ValueError, match='either a native decision'):
        RecoveryRun(binding, value, historical_results=[historical])
    value, historical = mixed_request('allow')
    value.resume[0].interrupt_id = 'wrong'
    with pytest.raises(ValueError, match='No saved SDK deferral matches this approval'):
        RecoveryRun(binding, value, historical_results=[historical])


@pytest.mark.asyncio
async def test_cold_restore_of_legacy_binding_verifies_transcript_and_fails_closed():
    binding = SessionBinding('native', 'original', deepcopy(PENDING))
    value, historical = mixed_request()
    reads = []
    async def load_history():
        reads.append(True)
        return [historical]
    assert (await RecoveryRun.restore(binding, value, (), load_history)).awaiting_decision
    value.resume = request('allow').resume
    assert (await RecoveryRun.restore(binding, value, (), load_history)).decision == {'behavior': 'allow'}
    assert len(reads) == 2
    value.resume[0].interrupt_id = 'wrong'
    with pytest.raises(ValueError, match='matches this approval'):
        await RecoveryRun.restore(binding, value, (), load_history)
    assert len(reads) == 2
    value.resume = request('allow').resume
    async def missing():
        return []
    with pytest.raises(ValueError, match='matches this frontend result'):
        await RecoveryRun.restore(binding, value, (), missing)
    async def unreadable():
        raise OSError('unreadable transcript')
    with pytest.raises(OSError, match='unreadable transcript'):
        await RecoveryRun.restore(binding, value, (), unreadable)


@pytest.mark.asyncio
async def test_real_sdk_session_store_reader_verifies_legacy_state_result():
    session_id = '11111111-1111-4111-8111-111111111111'
    class Store:
        async def append(self, key, entries):
            raise AssertionError('History verification must not write')
        async def load(self, key):
            assert key == {'project_key': '-original', 'session_id': session_id}
            return [
                {'type': 'user', 'uuid': 'user', 'parentUuid': None, 'sessionId': session_id,
                 'message': {'role': 'user', 'content': 'Update state then read'}},
                {'type': 'assistant', 'uuid': 'state', 'parentUuid': 'user', 'sessionId': session_id,
                 'message': {'role': 'assistant', 'content': [{'type': 'tool_use', 'id': 'state-call', 'name': 'mcp__ag_ui__ag_ui_update_state', 'input': {}}]}},
                {'type': 'user', 'uuid': 'result', 'parentUuid': 'state', 'sessionId': session_id,
                 'message': {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': 'state-call', 'content': [{'type': 'text', 'text': 'State updated successfully'}]}]}},
            ]
    async def load_history():
        return historical_tool_results(await get_session_messages_from_store(Store(), session_id, '/original'))
    value, _ = mixed_request('allow')
    run = await RecoveryRun.restore(SessionBinding(session_id, 'original', deepcopy(PENDING)), value, (), load_history)
    assert run.decision == {'behavior': 'allow'}
    assert run.binding.session_id == session_id


@pytest.mark.asyncio
async def test_verified_native_historical_error_in_client_metadata():
    history = historical_tool_results([SimpleNamespace(message={'content': [{
        'type': 'tool_result', 'tool_use_id': 'state-call',
        'content': 'Permission denied', 'is_error': True,
    }]})])
    value, _ = mixed_request('allow')
    result = history[0].model_copy(update={'error': None, 'metadata': {
        'ag-ui:tool-result': {'error': 'Tool execution failed'},
    }})
    value.messages[1] = result
    binding = SessionBinding('native', 'original', deepcopy(PENDING))
    async def load_history():
        return history
    run = await RecoveryRun.restore(binding, value, (), load_history)
    output = await run.hook(hook_input(), PENDING['id'], {})
    assert output['hookSpecificOutput']['permissionDecision'] == 'allow'
    for update in (
        {'content': 'changed'},
        {'error': 'different explicit error'},
        {'metadata': {'ag-ui:tool-result': {'error': 'different metadata error'}}},
        {'metadata': {'ag-ui:tool-result': {'error': True}}},
        {'metadata': {'ag-ui:tool-result': None}},
    ):
        value.messages[1] = result.model_copy(update=update)
        with pytest.raises(ValueError, match='matches this frontend result'):
            await RecoveryRun.restore(binding, value, (), load_history)


@pytest.mark.asyncio
@pytest.mark.parametrize('completed', [False, True])
async def test_parallel_siblings_require_native_results(completed):
    meeting = {'id': 'meeting', 'name': 'mcp__ag_ui__scheduleTime', 'input': {'duration': 30}}
    binding = SessionBinding('native', 'original', deepcopy(meeting))
    value = request()
    value.messages = [
        ToolMessage(id='pie-result', role='tool', tool_call_id='pie', content=''),
        ToolMessage(id='bar-result', role='tool', tool_call_id='bar', content=''),
        ToolMessage(id='meeting-result', role='tool', tool_call_id='meeting', content='Meeting declined'),
    ]
    content = [
        {'type': 'tool_use', 'id': 'pie', 'name': 'mcp__ag_ui__pieChart', 'input': {}},
        {'type': 'tool_use', 'id': 'bar', 'name': 'mcp__ag_ui__barChart', 'input': {}},
        {'type': 'tool_use', **meeting},
    ]
    if completed:
        content.extend({'type': 'tool_result', 'tool_use_id': call_id,
                        'content': [{'type': 'text', 'text': ''}]} for call_id in ('pie', 'bar'))
    history = historical_tool_results([SimpleNamespace(message={'content': content})])
    async def load_history():
        return history
    if not completed:
        # Native tool_use records alone do not establish delivered sibling replies.
        with pytest.raises(ValueError, match='matches this frontend result'):
            await RecoveryRun.restore(binding, value, (), load_history)
        assert binding.pending == meeting
        return
    run = await RecoveryRun.restore(binding, value, (), load_history)
    await run.hook(hook_input(tool_use_id=meeting['id'], tool_name=meeting['name'], tool_input=meeting['input']), meeting['id'], {})
    assert run.resolve_frontend_result('scheduleTime', meeting['input']) == {'content': 'Meeting declined', 'error': None}
    with pytest.raises(ValueError, match='no matching resumed result'):
        run.resolve_frontend_result('scheduleTime', meeting['input'])
    assert run.observe_tool_result(meeting['id'])
    assert binding.pending is None
@pytest.mark.asyncio
@pytest.mark.parametrize("new_input", [False, True])
async def test_new_user_input_survives_recovery_once_in_order(monkeypatch, make_input, new_input):
    from claude_agent_sdk import ResultMessage
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    calls = []
    class Store:
        async def load(self, thread): return SessionBinding("native-uuid", "profile", deepcopy(PENDING))
        async def save(self, thread, binding): pass
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            calls.append(prompt)
            if len(calls) == 1:
                assert prompt is None
                await self.options.hooks["PreToolUse"][-1].hooks[0](hook_input(), PENDING["id"], {})
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="native-uuid")
    monkeypatch.setattr(module, "SessionWorker", Worker)
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda *a, **kw: SimpleNamespace(session_id="native-uuid"))
    async def profile_options(profile): return {}
    adapter = ClaudeAgentAdapter("test", session_binding_store=Store(), resolve_profile=profile_options, execution_profile="profile")
    messages = [{"id": "old", "role": "user", "content": "Old instruction"},
                {"id": "call", "role": "assistant", "toolCalls": [{"id": PENDING["id"], "type": "function", "function": {"name": "Bash", "arguments": "{}"}}]}]
    if new_input: messages.append({"id": "new", "role": "user", "content": "New instruction"})
    inp = make_input(messages=messages)
    from ag_ui.core import RunAgentInput
    inp = RunAgentInput.model_validate({**inp.model_dump(), "resume": [dict(interruptId=PENDING["id"], status="resolved", payload={"behavior": "allow"})]})
    events = [e async for e in adapter.run(inp)]
    assert events[-1].type == "RUN_FINISHED"
    assert calls == ([None, "New instruction"] if new_input else [None])
    await adapter.shutdown()

def test_recovery_preserves_users_before_and_after_tool_result(make_input):
    from ag_ui_claude_sdk.utils import recovery_user_messages
    inp = make_input(messages=[
        {"id": "old", "role": "user", "content": "Old"},
        {"id": "call", "role": "assistant", "toolCalls": [{"id": "native", "type": "function", "function": {"name": "render", "arguments": "{}"}}]},
        {"id": "new-1", "role": "user", "content": "First"},
        {"id": "result", "role": "tool", "toolCallId": "native", "content": "Rendered"},
        {"id": "new-2", "role": "user", "content": [{"type": "text", "text": "Second"}]},
    ])
    assert [message.id for message in recovery_user_messages(inp, "native")] == ["new-1", "new-2"]

@pytest.mark.asyncio
async def test_failed_queued_user_turn_stops_later_prompts():
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    from claude_agent_sdk import ResultMessage
    adapter = ClaudeAgentAdapter("test")
    recovery = RecoveryRun(None, request())
    calls = []
    def result(error=False):
        return ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=error, num_turns=1, session_id="native")
    async def initial(): yield result()
    class Worker:
        async def query(self, prompt, session_id):
            calls.append(prompt)
            yield result(True)
    events = [e async for e in adapter._resume_with_user_input(Worker(), initial(), recovery, "thread", "profile", ["First", "Second"])]
    assert calls == ["First"]
    assert events[-1].is_error
    await adapter.shutdown()

@pytest.mark.asyncio
async def test_middleware_error_metadata_survives_restart(make_input):
    pending = {"id": "mcp-call", "name": "mcp__ag_ui__draw", "input": {}}
    inp = make_input(messages=[{"id": "result", "role": "tool", "toolCallId": pending["id"], "content": "original MCP error", "metadata": {"ag-ui:tool-result": {"error": ""}}}])
    run = RecoveryRun(SessionBinding("native", "profile", pending), inp)
    await run.hook({"hook_event_name": "PreToolUse", "tool_use_id": pending["id"], "tool_name": pending["name"], "tool_input": {}}, pending["id"], {})
    assert run.resolve_frontend_result("draw", {}) == {"content": "original MCP error", "error": ""}
    with pytest.raises(ValueError, match="no matching resumed result"):
        run.resolve_frontend_result("draw", {})

@pytest.mark.asyncio
async def test_batch_retains_all_siblings_and_refuses_cold_continuation():
    run = RecoveryRun(None, request(), ['Bash'])
    calls = [pending_call(id=f'batch-{i}', input={'command': f'echo {i}'}) for i in range(3)]
    for call in calls:
        await run.hook(hook_input(tool_use_id=call['id'], tool_input=call['input']), call['id'], {})
    run.observe('native', 'profile', event('tool_deferred', calls[-1]))
    assert run.binding.unsupported_pending_tools == calls
    with pytest.raises(ValueError, match='multiple pending tool calls'):
        run.assert_supported()
    saved = deepcopy(run.binding)
    with pytest.raises(ValueError, match='multiple pending tool calls'):
        RecoveryRun(saved, request())
    assert saved == run.binding


def test_unresolved_native_siblings_exclude_completed_empty_results():
    from ag_ui_claude_sdk.recovery import unresolved_tool_uses
    history = [SimpleNamespace(message={'content': [{'type': 'tool_use', **PENDING, 'id': f'call-{i}'} for i in range(3)]}),
               SimpleNamespace(message={'content': [{'type': 'tool_result', 'tool_use_id': 'call-0', 'content': ''}]})]
    assert [call['id'] for call in unresolved_tool_uses(history)] == ['call-1', 'call-2']
    history.append(SimpleNamespace(message={'content': [{'type': 'tool_result', 'tool_use_id': 'call-1', 'content': ''}]}))
    assert [call['id'] for call in unresolved_tool_uses(history)] == ['call-2']

@pytest.mark.asyncio
@pytest.mark.parametrize('native', [False, True])
async def test_legacy_batch_is_saved_and_rejected_before_query(monkeypatch, native):
    from ag_ui.core import RunAgentInput
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    calls = [pending_call(id=f'batch-{i}', name='Bash' if native else 'mcp__ag_ui__confirm') for i in range(3)]
    class Store:
        value = SessionBinding('original', 'profile', pending=calls[-1])
        async def load(self, thread): return deepcopy(self.value)
        async def save(self, thread, binding): self.value = deepcopy(binding)
    store = Store()
    monkeypatch.setattr(claude_agent_sdk, 'get_session_messages', lambda *a, **k: [SimpleNamespace(message={'content': [{'type': 'tool_use', **call} for call in calls]})])
    def unexpected_worker(*args, **kwargs):
        pytest.fail('Blocked batch must not start an SDK worker')
    monkeypatch.setattr(module, 'SessionWorker', unexpected_worker)
    submitted = RunAgentInput(thread_id='thread', run_id='run', state={}, tools=[], context=[], forwarded_props={},
        messages=([{'id': 'answer', 'role': 'tool', 'toolCallId': calls[-1]['id'], 'content': 'actual result'}] if not native else []) + [{'id': 'next', 'role': 'user', 'content': 'Keep this next message'}],
        resume=[{'interruptId': calls[-1]['id'], 'status': 'resolved', 'payload': {'behavior': 'allow'}}] if native else [])
    before = submitted.model_dump()
    async def profile(name): return {}
    adapter = ClaudeAgentAdapter('test', session_binding_store=store, resolve_profile=profile)
    try:
        events = [e async for e in adapter.run(submitted)]
    finally:
        await adapter.shutdown()
    assert events[-1].type == 'RUN_ERROR'
    assert 'multiple pending tool calls' in events[-1].message
    assert store.value.unsupported_pending_tools == calls
    assert store.value.pending == calls[-1]
    assert store.value.session_id == 'original'
    assert submitted.model_dump() == before

@pytest.mark.asyncio
async def test_unresolved_batch_is_retained_on_sdk_error():
    run = RecoveryRun(None, request(), ['Bash'])
    for call_id in ('first', 'second'):
        await run.hook(hook_input(tool_use_id=call_id), call_id, {})
    run.observe('native', 'profile', event(error=True))
    assert [call['id'] for call in run.binding.unsupported_pending_tools] == ['first', 'second']
    with pytest.raises(ValueError, match='multiple pending tool calls'):
        run.assert_supported()

@pytest.mark.asyncio
@pytest.mark.parametrize('cancelled', [False, True])
async def test_interrupted_batch_survives_fresh_adapter(monkeypatch, cancelled):
    import asyncio
    from dataclasses import asdict
    from ag_ui.core import RunAgentInput
    from claude_agent_sdk import SystemMessage
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    ready = asyncio.Event()
    calls = [pending_call(id=f'interrupted-{i}') for i in range(2)]
    class Store:
        value = None
        async def load(self, thread): return SessionBinding(**deepcopy(self.value)) if self.value else None
        async def save(self, thread, binding): self.value = asdict(binding)
    store = Store()
    queries = []
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            queries.append(prompt)
            yield SystemMessage(subtype='init', data={'session_id': 'original'})
            for call in calls:
                await self.options.hooks['PreToolUse'][-1].hooks[0](hook_input(session_id='original', tool_use_id=call['id']), call['id'], {})
            ready.set()
            if cancelled: await asyncio.Event().wait()
            else: raise RuntimeError('transport disconnected before result')
    monkeypatch.setattr(module, 'SessionWorker', Worker)
    async def profile(name): return {}
    def agent(): return ClaudeAgentAdapter('test', session_binding_store=store, resolve_profile=profile, defer_tools=['Bash'])
    initial = RunAgentInput(thread_id='thread', run_id='run', state=None, tools=[], context=[], forwarded_props={}, messages=[{'id':'user','role':'user','content':'start'}])
    first, second = agent(), agent()
    try:
        async def consume(): return [e async for e in first.run(initial)]
        task = asyncio.create_task(consume())
        waiting = asyncio.ensure_future(ready.wait())
        # Fail, rather than hang, when the run ends before both hooks ran.
        await asyncio.wait({task, waiting}, timeout=5, return_when=asyncio.FIRST_COMPLETED)
        if not ready.is_set():
            waiting.cancel()
            task.cancel()
            pytest.fail(f'The first run ended before deferring the batch: {task.exception() if task.done() and not task.cancelled() else "timed out"}')
        if cancelled:
            task.cancel()
            with pytest.raises(asyncio.CancelledError): await task
        else:
            first_events = await task
            assert first_events[-1].type == 'RUN_ERROR'
            assert 'transport disconnected before result' in first_events[-1].message
        assert store.value['unsupported_pending_tools'] == calls
        before = deepcopy(store.value)
        events = [e async for e in second.run(initial.model_copy(update={'run_id': 'fresh'}))]
        assert events[-1].type == 'RUN_ERROR'
        assert 'multiple pending tool calls' in events[-1].message
        assert store.value == before
        assert len(queries) == 1
    finally:
        await first.shutdown()
        await second.shutdown()



@pytest.mark.asyncio
@pytest.mark.parametrize('ending', ['success', 'sdk-error', 'exception'])
@pytest.mark.parametrize('child_order', ['none', 'first', 'last'])
async def test_completed_batch_does_not_block_next_turn(monkeypatch, ending, child_order):
    import json
    from dataclasses import asdict
    from ag_ui.core import RunAgentInput
    from claude_agent_sdk import AssistantMessage, ResultMessage, SystemMessage, UserMessage, ToolResultBlock, ToolUseBlock
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    calls = [pending_call(id=f'completed-{i}') for i in range(2)]
    child = {'id': 'completed-child', 'name': 'Read', 'input': {'file_path': 'example.txt'}}
    child_result = UserMessage(content=[ToolResultBlock(tool_use_id=child['id'],
        content='Child completed', is_error=False)], parent_tool_use_id='parent-agent')
    queries = []
    class Store:
        value = None
        async def load(self, thread): return SessionBinding(**json.loads(self.value)) if self.value else None
        async def save(self, thread, value): self.value = json.dumps(asdict(value))
    store = Store()
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            queries.append(prompt)
            yield SystemMessage(subtype='init', data={'session_id': 'original'})
            if len(queries) == 1:
                for call in calls:
                    await self.options.hooks['PreToolUse'][-1].hooks[0](
                        hook_input(session_id='original', tool_use_id=call['id']), call['id'], {})
                if child_order != 'none':
                    yield AssistantMessage(content=[ToolUseBlock(**child)], model='synthetic', parent_tool_use_id='parent-agent')
                if child_order == 'first': yield child_result
                yield UserMessage(content=[ToolResultBlock(tool_use_id=call['id'],
                    content='Actually completed', is_error=False) for call in calls])
                if child_order == 'last': yield child_result
                if ending == 'exception': raise RuntimeError('transport disconnected after completion')
            yield ResultMessage(subtype='success', duration_ms=1, duration_api_ms=1,
                is_error=len(queries) == 1 and ending == 'sdk-error',
                num_turns=1, session_id='original')
    monkeypatch.setattr(module, 'SessionWorker', Worker)
    monkeypatch.setattr(claude_agent_sdk, 'get_session_info', lambda *a, **k: SimpleNamespace(session_id='original'))
    async def profile(name): return {}
    def agent(): return ClaudeAgentAdapter('test', session_binding_store=store,
        resolve_profile=profile, defer_tools=['Bash'])
    initial = RunAgentInput(thread_id='thread', run_id='run', state=None, tools=[],
        context=[], forwarded_props={}, messages=[{'id':'start','role':'user','content':'start'}])
    first = agent()
    _ = [e async for e in first.run(initial)]
    await first.shutdown()
    saved = json.loads(store.value)
    assert saved['pending'] is None
    second = agent()
    followup = initial.model_copy(update={'run_id':'fresh', 'messages':[
        type(initial.messages[0]).model_validate({'id':'next','role':'user','content':'new user turn'})]})
    events = [e async for e in second.run(followup)]
    await second.shutdown()
    assert events[-1].type == 'RUN_FINISHED'
    assert len(queries) == 2
    # Re-read: what the second run saved, not the first run's snapshot.
    assert json.loads(store.value)['unsupported_pending_tools'] is None



@pytest.mark.parametrize('parent_deferred', [False, True])
def test_unresolved_non_deferred_child_does_not_block_parent_completion_or_restart(parent_deferred):
    import json
    from dataclasses import asdict
    run = RecoveryRun(None, request())
    run.observe_child_tool(deepcopy(PENDING), 'parent-agent')
    run.observe_tool_result('parent-agent')
    run.observe('native', 'profile', event('tool_deferred', pending_call(id='parent-read')) if parent_deferred else event())
    # The parent session never resumes a child inside a subagent transcript;
    # only a genuinely deferred child is retained as unsupported.
    assert run.binding.unsupported_pending_tools is None
    assert (run.binding.pending or {}).get('id') == ('parent-read' if parent_deferred else None)
    run.assert_supported()
    # The saved binding round-trips with no child left to clear, and a new
    # user turn is accepted; a parent deferral stays actionable.
    saved = SessionBinding(**json.loads(json.dumps(asdict(run.binding))))
    assert clear_stale_children(saved, new_user_turn()) is False
    restored = RecoveryRun(saved, new_user_turn())
    assert restored.awaiting_decision is parent_deferred
    assert [i['id'] for i in restored.interrupts] == (['parent-read'] if parent_deferred else [])


@pytest.mark.asyncio
@pytest.mark.parametrize('result_parent', ['parent-agent', 'wrong-parent'])
async def test_deferred_child_result_must_match_its_parent(result_parent):
    run = RecoveryRun(None, request(), ['Bash'])
    run.observe_child_tool(deepcopy(PENDING), 'parent-agent')
    assert (await run.hook(hook_input(), PENDING['id'], {}))['hookSpecificOutput']['permissionDecision'] == 'defer'
    changed = run.observe_tool_result(PENDING['id'], result_parent)
    run.observe('native', 'profile', event())
    if result_parent == 'parent-agent':
        # The correlated result resolves the deferred child.
        assert changed is False  # nothing was retained yet, so nothing to save
        assert run.binding.unsupported_pending_tools is None
        run.assert_supported()
    else:
        # A result under another parent is a different call: the deferred
        # child stays retained and keeps blocking.
        assert changed is False
        assert run.binding.unsupported_pending_tools == [{**PENDING, 'parentToolUseId': 'parent-agent', 'deferred': True}]
        with pytest.raises(ValueError, match='child deferral recovery is unsupported'):
            run.assert_supported()


@pytest.mark.asyncio
async def test_abandoned_child_does_not_hold_back_batch_completion():
    # A batch retained at turn end is cleared once all its calls resolve; an
    # abandoned child dropped at that turn end must not keep it retained.
    run = RecoveryRun(None, request(), ['Bash'])
    run.observe_child_tool(pending_call(id='abandoned-child'), 'parent-agent')
    for call_id in ('first', 'second'):
        await run.hook(hook_input(tool_use_id=call_id), call_id, {})
    run.observe('native', 'profile', event(error=True))
    assert [call['id'] for call in run.binding.unsupported_pending_tools] == ['first', 'second']
    assert run.observe_tool_result('first') is False
    assert run.observe_tool_result('second') is True
    assert run.binding.unsupported_pending_tools is None


@pytest.mark.asyncio
async def test_approval_forwards_updated_input_and_message():
    binding = SessionBinding('native', 'profile', pending=deepcopy(PENDING))
    approval = SimpleNamespace(resume=[SimpleNamespace(interrupt_id=PENDING['id'], status='resolved', payload={
        'behavior': 'allow', 'message': 'edited', 'updatedInput': {'command': 'echo edited'}})], messages=[])
    run = RecoveryRun(binding, approval)
    output = (await run.hook(hook_input(), PENDING['id'], {}))['hookSpecificOutput']
    assert output == {'hookEventName': 'PreToolUse', 'permissionDecision': 'allow',
                      'permissionDecisionReason': 'edited', 'updatedInput': {'command': 'echo edited'}}


def test_sdk_deferred_tool_use_dataclass_is_saved_as_pending():
    from claude_agent_sdk.types import DeferredToolUse
    run = RecoveryRun(None, request())
    run.observe('native', 'profile', event('tool_deferred', DeferredToolUse(**deepcopy(PENDING))))
    assert run.binding.pending == PENDING
    assert run.interrupts[0]['metadata']['input'] == PENDING['input']


def test_correlated_child_result_allows_parent_completion():
    run = RecoveryRun(None, request())
    run.observe_child_tool(deepcopy(PENDING), 'parent-agent')
    run.observe_tool_result(PENDING['id'], 'parent-agent')
    run.observe('native', 'profile', event())
    run.assert_supported()
    assert run.binding.unsupported_pending_tools is None

@pytest.mark.asyncio
@pytest.mark.parametrize('resolved', [False, True])
async def test_adapter_open_background_child_does_not_block_parent_completion(resolved):
    from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
    from claude_agent_sdk import AssistantMessage, UserMessage, ToolUseBlock, ToolResultBlock, SystemMessage, ResultMessage
    saved = []
    class Store:
        async def save(self, thread_id, binding):
            saved.append(deepcopy(binding))
    async def profile(_):
        return {}
    adapter = ClaudeAgentAdapter(name="test", session_binding_store=Store(), resolve_profile=profile)
    run = RecoveryRun(None, request())
    async def stream():
        yield SystemMessage(subtype='init', data={'session_id': 'native'})
        yield AssistantMessage(content=[ToolUseBlock(**deepcopy(PENDING))], model='synthetic', parent_tool_use_id='parent-agent')
        yield UserMessage(content=[ToolResultBlock(tool_use_id='parent-agent', content='Agent launched')])
        yield SystemMessage(subtype='task_notification', data={'status': 'completed', 'tool_use_id': 'parent-agent'})
        if resolved:
            yield UserMessage(content=[ToolResultBlock(tool_use_id=PENDING['id'], content='actual result')], parent_tool_use_id='parent-agent')
        yield ResultMessage(subtype='success', duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id='native')
    # A background subagent's child calls may still be open when the parent
    # turn completes; the binding saved at turn end does not retain them.
    try:
        assert len([m async for m in adapter._observe_recovery(stream(), run, 'public', 'profile')]) == (6 if resolved else 5)
    finally:
        await adapter.shutdown()
    assert saved, 'turn end must save the binding'
    assert saved[-1].session_id == 'native'
    assert saved[-1].pending is None
    assert saved[-1].unsupported_pending_tools is None


def test_child_deferral_is_not_promoted_to_parent_approval():
    run = RecoveryRun(None, request())
    run.observe_child_tool(deepcopy(PENDING), 'parent-agent')
    run.observe('native', 'profile', event('tool_deferred', deepcopy(PENDING)))
    assert run.binding.pending is None
    assert run.binding.unsupported_pending_tools == [{**PENDING, 'parentToolUseId': 'parent-agent', 'deferred': True}]
    with pytest.raises(ValueError, match='child deferral recovery is unsupported'):
        run.assert_supported()
    # A genuinely deferred child keeps blocking later turns, even a new user message.
    with pytest.raises(ValueError, match='child deferral recovery is unsupported'):
        RecoveryRun(deepcopy(run.binding), new_user_turn())


def test_error_result_mid_subagent_does_not_retain_children():
    run = RecoveryRun(None, request())
    run.observe_child_tool(deepcopy(PENDING), 'parent-agent')
    run.observe('native', 'profile', event(error=True))
    assert run.binding.unsupported_pending_tools is None
    run.assert_supported()
    RecoveryRun(deepcopy(run.binding), new_user_turn())


LEGACY_CHILD = pending_call(id='legacy-child', parentToolUseId='parent-agent')


def test_legacy_child_only_binding_is_cleared_by_new_user_message():
    binding = SessionBinding('native', 'profile', unsupported_pending_tools=[deepcopy(LEGACY_CHILD)])
    assert clear_stale_children(binding, new_user_turn()) is True
    assert binding.unsupported_pending_tools is None
    run = RecoveryRun(binding, new_user_turn())
    run.assert_supported()
    assert not run.awaiting_decision


def test_recovery_run_never_clears_children_itself():
    # Clearing has a single owner: the adapter clears and saves before it
    # restores. The constructor must neither clear nor mutate the binding.
    binding = SessionBinding('native', 'profile', unsupported_pending_tools=[deepcopy(LEGACY_CHILD)])
    before = deepcopy(binding)
    with pytest.raises(ValueError, match='child tool calls remain unresolved'):
        RecoveryRun(binding, new_user_turn())
    assert binding == before


@pytest.mark.parametrize('case', ['resume', 'tool-result', 'pending-child', 'parent-entry', 'deferred-marker',
                                  'empty-history', 'assistant-last'])
def test_legacy_child_binding_still_blocks_non_new_turns(case):
    # Every case keeps a child entry, so the child check (which runs before
    # the batch check) is the one that refuses, even with a parent entry.
    binding = SessionBinding('native', 'profile', unsupported_pending_tools=[deepcopy(LEGACY_CHILD)])
    incoming = new_user_turn()
    if case == 'resume':
        incoming = request('allow', 'legacy-child')
    elif case == 'tool-result':
        incoming.messages.append(ToolMessage(id='r', role='tool', tool_call_id='legacy-child', content='late'))
    elif case == 'pending-child':
        binding.pending = {key: deepcopy(LEGACY_CHILD[key]) for key in ('id', 'name', 'input')}
    elif case == 'parent-entry':
        binding.unsupported_pending_tools.append(pending_call(id='parent-call'))
    elif case == 'empty-history':
        incoming.messages = []
    elif case == 'assistant-last':
        from ag_ui.core import AssistantMessage
        incoming.messages.append(AssistantMessage(id='reply', role='assistant', content='no new user turn'))
    else:
        binding.unsupported_pending_tools[0]['deferred'] = True
    before = deepcopy(binding)
    assert clear_stale_children(binding, incoming) is False
    assert binding == before
    with pytest.raises(ValueError, match='^Claude SDK child tool calls remain unresolved'):
        RecoveryRun(binding, incoming)
    assert binding == before


def _subagent_adapter_harness(monkeypatch, store, first_turn):
    from ag_ui.core import RunAgentInput
    from claude_agent_sdk import ResultMessage, SystemMessage
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    queries, at_start = [], []
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            queries.append(prompt)
            at_start.append(store.value)
            yield SystemMessage(subtype='init', data={'session_id': 'original'})
            is_error = False
            if len(queries) == 1 and first_turn is not None:
                for message in first_turn():
                    yield message
                is_error = True
            yield ResultMessage(subtype='error_during_execution' if is_error else 'success', duration_ms=1,
                duration_api_ms=1, is_error=is_error, num_turns=1, session_id='original')
    monkeypatch.setattr(module, 'SessionWorker', Worker)
    monkeypatch.setattr(claude_agent_sdk, 'get_session_info', lambda *a, **k: SimpleNamespace(session_id='original'))
    async def profile(name): return {}
    def agent(): return ClaudeAgentAdapter('test', session_binding_store=store, resolve_profile=profile)
    def turn(run_id, text):
        return RunAgentInput(thread_id='thread', run_id=run_id, state=None, tools=[], context=[],
            forwarded_props={}, messages=[{'id': run_id, 'role': 'user', 'content': text}])
    return agent, turn, queries, at_start


class _JsonStore:
    value = None
    async def load(self, thread):
        import json
        return SessionBinding(**json.loads(self.value)) if self.value else None
    async def save(self, thread, value):
        import json
        from dataclasses import asdict
        self.value = json.dumps(asdict(value))


@pytest.mark.asyncio
async def test_adapter_error_result_mid_subagent_allows_next_message(monkeypatch):
    import json
    from claude_agent_sdk import AssistantMessage, ToolUseBlock
    def first_turn():
        yield AssistantMessage(content=[ToolUseBlock(id='parent-agent', name='Agent', input={'prompt': 'work'})], model='synthetic')
        yield AssistantMessage(content=[ToolUseBlock(**PENDING)], model='synthetic', parent_tool_use_id='parent-agent')
    store = _JsonStore()
    agent, turn, queries, _ = _subagent_adapter_harness(monkeypatch, store, first_turn)
    first = agent()
    _ = [e async for e in first.run(turn('run', 'start'))]
    await first.shutdown()
    assert json.loads(store.value)['unsupported_pending_tools'] is None
    second = agent()
    events = [e async for e in second.run(turn('fresh', 'next'))]
    await second.shutdown()
    assert events[-1].type == 'RUN_FINISHED'
    assert len(queries) == 2


@pytest.mark.asyncio
async def test_adapter_clears_legacy_child_only_binding_on_new_user_message(monkeypatch):
    import json
    from dataclasses import asdict
    store = _JsonStore()
    store.value = json.dumps(asdict(SessionBinding('original', 'default', unsupported_pending_tools=[deepcopy(LEGACY_CHILD)])))
    agent, turn, queries, at_start = _subagent_adapter_harness(monkeypatch, store, None)
    adapter = agent()
    events = [e async for e in adapter.run(turn('fresh', 'next'))]
    await adapter.shutdown()
    assert events[-1].type == 'RUN_FINISHED'
    assert len(queries) == 1
    # Cleared and persisted before the SDK starts.
    assert json.loads(at_start[0])['unsupported_pending_tools'] is None
    assert json.loads(store.value)['unsupported_pending_tools'] is None


@pytest.mark.asyncio
@pytest.mark.parametrize('history', ['empty', 'assistant-last'])
async def test_adapter_keeps_legacy_child_binding_without_a_user_turn(monkeypatch, history):
    import json
    from dataclasses import asdict
    from ag_ui.core import RunAgentInput
    store = _JsonStore()
    store.value = json.dumps(asdict(SessionBinding('original', 'default', unsupported_pending_tools=[deepcopy(LEGACY_CHILD)])))
    before = store.value
    agent, _, queries, _ = _subagent_adapter_harness(monkeypatch, store, None)
    messages = [] if history == 'empty' else [
        {'id': 'start', 'role': 'user', 'content': 'start'},
        {'id': 'reply', 'role': 'assistant', 'content': 'no new user turn'}]
    adapter = agent()
    try:
        events = [e async for e in adapter.run(RunAgentInput(thread_id='thread', run_id='run', state=None, tools=[],
            context=[], forwarded_props={}, messages=messages))]
    finally:
        await adapter.shutdown()
    assert events[-1].type == 'RUN_ERROR'
    assert 'child tool calls remain unresolved' in events[-1].message
    assert queries == []
    assert store.value == before


@pytest.mark.asyncio
async def test_cleared_legacy_child_binding_still_checks_pending_siblings(monkeypatch):
    # Older releases could save a parent pending call next to child-only
    # entries. Clearing the children leaves a single pending call, which
    # must still get the native-history sibling check.
    from ag_ui.core import RunAgentInput
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    import claude_agent_sdk
    pending = pending_call(name='mcp__ag_ui__confirm')
    sibling = pending_call(id='sibling', name='mcp__ag_ui__confirm')
    class Store:
        value = SessionBinding('original', 'profile', pending=deepcopy(pending), unsupported_pending_tools=[deepcopy(LEGACY_CHILD)])
        async def load(self, thread): return deepcopy(self.value)
        async def save(self, thread, binding): self.value = deepcopy(binding)
    store = Store()
    monkeypatch.setattr(claude_agent_sdk, 'get_session_messages', lambda *a, **k: [SimpleNamespace(message={'content': [{'type': 'tool_use', **call} for call in (pending, sibling)]})])
    def unexpected_worker(*args, **kwargs):
        pytest.fail('Unresolved siblings must not start an SDK worker')
    monkeypatch.setattr(module, 'SessionWorker', unexpected_worker)
    submitted = RunAgentInput(thread_id='thread', run_id='run', state={}, tools=[], context=[], forwarded_props={}, resume=[],
        messages=[{'id': 'answer', 'role': 'tool', 'toolCallId': pending['id'], 'content': 'actual result'},
                  {'id': 'next', 'role': 'user', 'content': 'Keep this next message'}])
    async def profile(name): return {}
    adapter = ClaudeAgentAdapter('test', session_binding_store=store, resolve_profile=profile)
    try:
        events = [e async for e in adapter.run(submitted)]
    finally:
        await adapter.shutdown()
    assert events[-1].type == 'RUN_ERROR'
    assert 'multiple pending tool calls' in events[-1].message
    assert store.value.unsupported_pending_tools == [pending, sibling]
    assert store.value.pending == pending


# ── Guards on the saved call: each fails closed instead of losing the call ──

FRONTEND = {'id': 'frontend-call', 'name': 'mcp__ag_ui__confirm', 'input': {'ok': True}}


def frontend_result_turn(*extra):
    return SimpleNamespace(resume=[], tools=[], messages=[
        ToolMessage(id='result', role='tool', tool_call_id=FRONTEND['id'], content='confirmed'), *extra])


def frontend_hook_input():
    return {'hook_event_name': 'PreToolUse', 'tool_use_id': FRONTEND['id'],
            'tool_name': FRONTEND['name'], 'tool_input': deepcopy(FRONTEND['input'])}


def test_duplicate_frontend_results_are_refused_even_before_a_user_message():
    from ag_ui.core import UserMessage
    duplicate = ToolMessage(id='again', role='tool', tool_call_id=FRONTEND['id'], content='confirmed')
    later = UserMessage(id='next', role='user', content='next')
    with pytest.raises(ValueError, match='^Multiple results for one deferred tool call$'):
        RecoveryRun(SessionBinding('native', 'profile', deepcopy(FRONTEND)), frontend_result_turn(duplicate, later))


@pytest.mark.asyncio
async def test_cancelled_approval_denies_with_a_reason():
    cancelled = SimpleNamespace(messages=[], resume=[SimpleNamespace(
        interrupt_id=PENDING['id'], status='cancelled', payload=None)])
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), cancelled)
    output = (await run.hook(hook_input(), PENDING['id'], {}))['hookSpecificOutput']
    assert output == {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny',
                      'permissionDecisionReason': 'Cancelled by user'}


@pytest.mark.parametrize('payload', [None, {}, {'behavior': 'maybe'}, 'allow'])
def test_resolved_approval_requires_allow_or_deny(payload):
    approval = SimpleNamespace(messages=[], resume=[SimpleNamespace(
        interrupt_id=PENDING['id'], status='resolved', payload=payload)])
    with pytest.raises(ValueError, match='requires behavior: allow or deny'):
        RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), approval)


def test_result_for_saved_call_without_its_hook_is_refused():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), request('allow'))
    with pytest.raises(ValueError, match='without applying its approval hook'):
        run.observe_tool_result(PENDING['id'])
    assert run.binding.pending == PENDING


def test_completion_without_replaying_the_saved_call_is_refused():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(PENDING)), request('allow'))
    with pytest.raises(ValueError, match='did not replay the saved deferred tool call'):
        run.observe('native', 'profile', event())
    assert run.binding.pending == PENDING


@pytest.mark.asyncio
async def test_frontend_result_must_reach_the_original_tool():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(FRONTEND)), frontend_result_turn())
    await run.hook(frontend_hook_input(), FRONTEND['id'], {})
    with pytest.raises(ValueError, match='did not deliver the submitted frontend result'):
        run.observe('native', 'profile', event())
    with pytest.raises(ValueError, match='omitted the submitted frontend result'):
        run.observe_tool_result(FRONTEND['id'])
    assert run.binding.pending == FRONTEND


@pytest.mark.asyncio
async def test_frontend_result_only_matches_the_saved_arguments():
    run = RecoveryRun(SessionBinding('native', 'profile', deepcopy(FRONTEND)), frontend_result_turn())
    await run.hook(frontend_hook_input(), FRONTEND['id'], {})
    with pytest.raises(ValueError, match='no matching resumed result'):
        run.resolve_frontend_result('confirm', {'ok': False})
    assert run.resolve_frontend_result('confirm', deepcopy(FRONTEND['input'])) == {'content': 'confirmed', 'error': None}
    assert run.observe_tool_result(FRONTEND['id']) is True
    assert run.binding.pending is None


def test_new_turn_clears_a_resolved_single_retained_call():
    binding = SessionBinding('native', 'profile', unsupported_pending_tools=[deepcopy(PENDING)])
    run = RecoveryRun(binding, new_user_turn())
    run.observe('native', 'profile', event())
    assert binding.unsupported_pending_tools is None


def test_resumed_call_keeps_the_tools_it_was_deferred_with():
    from ag_ui.core import Tool
    saved_tools = [{'name': 'confirm', 'description': 'Confirm', 'parameters': {'type': 'object'}}]
    current = SimpleNamespace(resume=[], messages=[], tools=[Tool(name='other', description='Other', parameters={'type': 'object'})])
    binding = SessionBinding('native', 'profile', deepcopy(FRONTEND), frontend_tools=deepcopy(saved_tools))
    run = RecoveryRun(binding, current)
    assert run.tools == saved_tools
    run.observe('native', 'profile')
    assert binding.frontend_tools == saved_tools
    # Without a pending call the run takes the tools it was sent.
    fresh = RecoveryRun(SessionBinding('native', 'profile', frontend_tools=deepcopy(saved_tools)), current)
    assert [tool['name'] for tool in fresh.tools] == ['other']


@pytest.mark.parametrize('deferred', [
    {'name': 'Bash', 'input': {}},
    {'id': 'call', 'input': {}},
    {'id': 'call', 'name': 'Bash'},
    {'id': 'call', 'name': 'Bash', 'input': 'not a dict'},
])
def test_deferral_without_identity_or_input_is_refused(deferred):
    run = RecoveryRun(None, request())
    with pytest.raises(ValueError, match='missing its original tool identity/input'):
        run.observe('native', 'profile', event('tool_deferred', deferred))


@pytest.mark.asyncio
async def test_retained_batch_waits_for_its_open_children():
    run = RecoveryRun(None, request(), ['Bash'])
    for call_id in ('first', 'second'):
        await run.hook(hook_input(tool_use_id=call_id), call_id, {})
    assert run.checkpoint_deferred('native', 'profile') is True
    assert [call['id'] for call in run.binding.unsupported_pending_tools] == ['first', 'second']
    run.observe_child_tool(pending_call(id='child'), 'parent-agent')
    assert run.observe_tool_result('first') is False
    assert run.observe_tool_result('second') is False
    assert [call['id'] for call in run.binding.unsupported_pending_tools] == ['first', 'second']
    assert run.observe_tool_result('child', 'parent-agent') is True
    assert run.binding.unsupported_pending_tools is None


# ── SDK-only subagent child calls in the client's tool-call stream ──

def _client_pending_tool_calls(events):
    """Pending calls as the AG-UI client derives them when RUN_FINISHED names
    none: every TOOL_CALL_START without a TOOL_CALL_RESULT (the TypeScript
    client reducer, ``apply/default.ts``, applies the same rule)."""
    finished = events[-1]
    assert finished.type == 'RUN_FINISHED'
    named = getattr(getattr(finished, 'outcome', None), 'pending_tool_call_ids', None)
    if named:
        return list(named)
    started = [e.tool_call_id for e in events if e.type == 'TOOL_CALL_START']
    answered = {e.tool_call_id for e in events if e.type == 'TOOL_CALL_RESULT'}
    return [call_id for call_id in started if call_id not in answered]


def _tool_events(events, call_id):
    kinds = ('TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT')
    return [e for e in events if e.type in kinds and getattr(e, 'tool_call_id', None) == call_id]


def _index(events, kind, call_id):
    return next(i for i, e in enumerate(events) if e.type == kind and getattr(e, 'tool_call_id', None) == call_id)


CHILD = {'id': 'child-read', 'name': 'Read', 'input': {'file_path': '/fixture'}}


def _child_turn(path, *, child_result='none', frontend=None, deferred_child=None, hook=None):
    """child_result: 'none', 'live' (before the parent's result) or 'late' (after the turn's ResultMessage)."""
    from claude_agent_sdk import AssistantMessage, UserMessage, ToolUseBlock, ToolResultBlock, ResultMessage, SystemMessage
    from claude_agent_sdk.types import StreamEvent
    async def turn():
        yield SystemMessage(subtype='init', data={'session_id': 'original'})
        yield AssistantMessage(content=[ToolUseBlock(id='parent-agent', name='Agent', input={'prompt': 'work', 'run_in_background': True})], model='synthetic')
        child = deferred_child or CHILD
        if path == 'streamed':
            for event in ({'type': 'message_start', 'message': {'id': 'child-message'}},
                          {'type': 'content_block_start', 'content_block': {'type': 'tool_use', 'id': child['id'], 'name': child['name'], 'input': {}}},
                          {'type': 'content_block_delta', 'delta': {'type': 'input_json_delta', 'partial_json': json.dumps(child['input'])}},
                          {'type': 'content_block_stop'}, {'type': 'message_stop'}):
                yield StreamEvent(uuid='child-stream', session_id='original', event=event, parent_tool_use_id='parent-agent')
        yield AssistantMessage(content=[ToolUseBlock(**child)], model='synthetic', parent_tool_use_id='parent-agent')
        result = {}
        if deferred_child:
            await hook({'hook_event_name': 'PreToolUse', 'tool_name': child['name'], 'tool_use_id': child['id'],
                        'tool_input': child['input']}, child['id'], {})
            result = {'stop_reason': 'tool_deferred', 'deferred_tool_use': child}
        answer = UserMessage(content=[ToolResultBlock(tool_use_id=CHILD['id'], content='child done')], parent_tool_use_id='parent-agent')
        if not deferred_child:
            yield UserMessage(content=[ToolResultBlock(tool_use_id='parent-agent', content='Agent launched')])
        if child_result == 'live':
            yield answer
        if frontend:
            yield AssistantMessage(content=[ToolUseBlock(**frontend)], model='synthetic')
            await hook({'hook_event_name': 'PreToolUse', 'tool_name': frontend['name'], 'tool_use_id': frontend['id'],
                        'tool_input': frontend['input']}, frontend['id'], {})
            result = {'stop_reason': 'tool_deferred', 'deferred_tool_use': frontend}
        yield ResultMessage(subtype='success', duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                            session_id='original', **result)
        if child_result == 'late':
            yield answer
    return turn()


def _child_adapter(monkeypatch, store, **turn_options):
    from ag_ui_claude_sdk import ClaudeAgentAdapter
    import ag_ui_claude_sdk.adapter as module
    class Worker:
        def __init__(self, thread, options): self.options = options
        async def start(self): pass
        async def stop(self): pass
        def is_alive(self): return True
        async def query(self, prompt, session_id):
            async for message in _child_turn(hook=self.options.hooks['PreToolUse'][-1].hooks[0], **turn_options):
                yield message
    monkeypatch.setattr(module, 'SessionWorker', Worker)
    async def profile(name): return {}
    return ClaudeAgentAdapter('test', session_binding_store=store, resolve_profile=profile)


def _child_input():
    from ag_ui.core import RunAgentInput
    return RunAgentInput(thread_id='thread', run_id='run', state=None, context=[], forwarded_props={},
        tools=[{'name': 'confirm', 'description': '', 'parameters': {'type': 'object'}}],
        messages=[{'id': 'start', 'role': 'user', 'content': 'start'}])


async def _run_child_turn(monkeypatch, store=None, **turn_options):
    adapter = _child_adapter(monkeypatch, store or _JsonStore(), **turn_options)
    try:
        return [e async for e in adapter.run(_child_input())]
    finally:
        await adapter.shutdown()


@pytest.mark.asyncio
async def test_child_call_streams_live_before_its_result(monkeypatch):
    events = await _run_child_turn(monkeypatch, path='complete', child_result='live')
    assert [e.type for e in _tool_events(events, CHILD['id'])] == [
        'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT']
    assert _index(events, 'TOOL_CALL_START', CHILD['id']) < _index(events, 'TOOL_CALL_RESULT', 'parent-agent')
    assert _tool_events(events, CHILD['id'])[-1].content == 'child done'
    assert _client_pending_tool_calls(events) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["streamed", "complete"])
@pytest.mark.parametrize("answer", ["none", "late", "live"])
async def test_default_worker_child_results(monkeypatch, path, answer):
    import claude_agent_sdk
    from ag_ui_claude_sdk import ABANDONED_CHILD_TOOL_RESULT, ClaudeAgentAdapter

    class Client:
        def __init__(self, options):
            pass

        async def connect(self):
            pass

        async def query(self, prompt, session_id):
            pass

        def receive_response(self):
            return _child_turn(path, child_result=answer)

        async def disconnect(self):
            pass

    monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", Client)
    adapter = ClaudeAgentAdapter("test")
    try:
        request = _child_input().model_copy(update={"tools": []})
        events = [event async for event in adapter.run(request)]
    finally:
        await adapter.shutdown()

    results = [e.content for e in _tool_events(events, CHILD["id"]) if e.type == "TOOL_CALL_RESULT"]
    assert results == ["child done" if answer == "live" else ABANDONED_CHILD_TOOL_RESULT]
    assert _client_pending_tool_calls(events) == []


@pytest.mark.asyncio
@pytest.mark.parametrize('path', ['streamed', 'complete'])
async def test_abandoned_child_is_closed_once_as_not_finished(monkeypatch, path):
    from ag_ui_claude_sdk import ABANDONED_CHILD_TOOL_RESULT
    assert ABANDONED_CHILD_TOOL_RESULT == 'The subagent ended before this call returned a result.'
    # The late answer after the turn's ResultMessage is not sent a second time.
    events = await _run_child_turn(monkeypatch, path=path, child_result='late')
    assert events[-1].type == 'RUN_FINISHED'
    child_events = _tool_events(events, CHILD['id'])
    assert [e.type for e in child_events] == ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT']
    assert _index(events, 'TOOL_CALL_START', CHILD['id']) < _index(events, 'TOOL_CALL_RESULT', 'parent-agent')
    assert child_events[-1].content == ABANDONED_CHILD_TOOL_RESULT
    snapshot = [e for e in events if e.type == 'MESSAGES_SNAPSHOT'][-1]
    closing = [m for m in snapshot.messages if m.role == 'tool' and m.tool_call_id == CHILD['id']]
    assert [(m.content, m.error) for m in closing] == [(ABANDONED_CHILD_TOOL_RESULT, ABANDONED_CHILD_TOOL_RESULT)]
    assert _client_pending_tool_calls(events) == []


@pytest.mark.asyncio
async def test_deferred_frontend_call_stays_pending_next_to_an_abandoned_child(monkeypatch):
    import json as _json
    from ag_ui_claude_sdk import ABANDONED_CHILD_TOOL_RESULT
    store = _JsonStore()
    events = await _run_child_turn(monkeypatch, store, path='complete', frontend=deepcopy(FRONTEND))
    assert events[-1].type == 'RUN_FINISHED'
    assert events[-1].outcome.pending_tool_call_ids == [FRONTEND['id']]
    assert [e.type for e in _tool_events(events, FRONTEND['id'])] == ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END']
    assert _tool_events(events, CHILD['id'])[-1].content == ABANDONED_CHILD_TOOL_RESULT
    assert _client_pending_tool_calls(events) == [FRONTEND['id']]
    assert _json.loads(store.value)['pending'] == FRONTEND


@pytest.mark.asyncio
async def test_deferred_child_gets_no_closing_result(monkeypatch):
    import json as _json
    store = _JsonStore()
    deferred_child = {**deepcopy(FRONTEND), 'id': 'deferred-child'}
    events = await _run_child_turn(monkeypatch, store, path='complete', deferred_child=deferred_child)
    assert [e.type for e in _tool_events(events, 'deferred-child')] == ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END']
    assert _json.loads(store.value)['unsupported_pending_tools'] == [
        {**deferred_child, 'parentToolUseId': 'parent-agent', 'deferred': True}]
