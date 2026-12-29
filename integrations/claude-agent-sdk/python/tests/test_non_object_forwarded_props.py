"""forwardedProps that are not an object (AG-UI allows any JSON value there)."""

import pytest

from ag_ui.core import EventType
from claude_agent_sdk import ResultMessage

import ag_ui_claude_sdk.adapter as adapter_module
from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
from ag_ui_claude_sdk.openbot_files import DOWNLOAD_TOOL_NAME

from .test_openbot_files import SEND_FILE_UPLOADS, TOKEN, _tools_of, capture_servers


class _Worker:
    def __init__(self, thread, options):
        pass

    async def start(self): pass
    async def stop(self, timeout=None): pass
    def is_alive(self): return True

    async def query(self, prompt, session_id):
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                            session_id="native")


class _NativeRecovery:
    def __init__(self, config, executors):
        self.session_id = None
        self.outcome = None

    async def run(self, input_data, options, prompt):
        if False:
            yield

    def stop(self): pass


@pytest.mark.parametrize("props", [["openbotRun", "x"], "a string", 7])
@pytest.mark.parametrize("path", ["tools", "native"])
async def test_a_run_with_non_object_forwarded_props_finishes(monkeypatch, make_input, props, path):
    monkeypatch.setattr(adapter_module, "SessionWorker", _Worker)
    import ag_ui_claude_sdk.native_recovery as native_recovery
    monkeypatch.setattr(native_recovery, "NativeChildRecovery", _NativeRecovery)
    # OpenBot configured and its send_file offered: the run reads openbotRun
    # from forwardedProps, so props that are not an object reach that reading.
    adapter = ClaudeAgentAdapter("t", native_child_recovery=object() if path == "native" else None,
                                 openbot_url="https://openbot.test", openbot_agent_token=TOKEN)
    servers = capture_servers(adapter)
    tool = {"name": "pick", "description": "d", "parameters": {"type": "object", "properties": {}}}
    inp = make_input(messages=[{"id": "u", "role": "user", "content": "hi"}], tools=[tool, SEND_FILE_UPLOADS])
    inp = inp.model_copy(update={"forwarded_props": props})
    try:
        events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED, [getattr(e, "message", None) for e in events]
    # Read as carrying no openbotRun: send_file takes contents only, and no download is offered.
    tools = await _tools_of(servers[-1])
    assert "path" not in tools["send_file"].inputSchema["properties"]
    assert DOWNLOAD_TOOL_NAME not in tools and "pick" in tools
