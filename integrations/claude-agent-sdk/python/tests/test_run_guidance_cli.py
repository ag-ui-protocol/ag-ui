"""Exercise prompt refresh and frontend recovery through the bundled Claude CLI."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from ag_ui_claude_sdk import ClaudeAgentAdapter

TOOL_CALL_ID = "toolu_01RunGuidanceRegression"
TOOL_RESULT = "synthetic frontend result"


class MessagesAPI(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        path = self.path.split("?", 1)[0]
        if path == "/v1/messages/count_tokens":
            self.send_body("application/json", b'{"input_tokens":100}')
            return
        if path != "/v1/messages":
            self.send_error(404)
            return

        requests = self.server.model_requests
        requests.append(request)
        if len(requests) == 1:
            block = {"type": "tool_use", "id": TOOL_CALL_ID, "name": "mcp__ag_ui__check", "input": {}}
            delta = {"type": "input_json_delta", "partial_json": "{}"}
            stop_reason = "tool_use"
        else:
            block = {"type": "text", "text": ""}
            delta = {"type": "text_delta", "text": "Synthetic answer"}
            stop_reason = "end_turn"

        events = [
            {"type": "message_start", "message": {
                "id": f"msg_run_guidance_{len(requests)}", "type": "message", "role": "assistant",
                "model": request["model"], "content": [], "stop_reason": None, "stop_sequence": None,
                "usage": {"input_tokens": 100, "output_tokens": 1},
            }},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": None},
             "usage": {"output_tokens": 10}},
            {"type": "message_stop"},
        ]
        stream = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)
        self.send_body("text/event-stream", stream.encode())

    def send_body(self, content_type, body):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.mark.asyncio
async def test_bundled_cli_refreshes_guidance_on_frontend_handback_and_clears_it(tmp_path, monkeypatch, make_input):
    config = str(tmp_path / "claude")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", config)
    thread_id = str(uuid4())
    tool = {"name": "check", "description": "Synthetic frontend tool",
            "parameters": {"type": "object", "properties": {}}}
    initial = make_input(thread_id=thread_id, state={}, tools=[tool], messages=[
        {"id": "standing-role:current", "role": "system", "content": "WIRE_ROLE_A"},
        {"id": "granted-tools:current", "role": "system", "content": "WIRE_TOOLS_A"},
        {"id": "user", "role": "user", "content": "Call the frontend tool"},
    ])
    handback = make_input(thread_id=thread_id, run_id="handback", state={}, messages=[
        {"id": "answer", "role": "tool", "toolCallId": TOOL_CALL_ID, "content": TOOL_RESULT},
    ], context=[
        {"description": "OpenBot standing role", "value": "WIRE_ROLE_B"},
        {"description": "OpenBot granted tools guidance", "value": "WIRE_TOOLS_B"},
    ])
    clear = make_input(thread_id=thread_id, run_id="clear", state={}, messages=[
        {"id": "followup", "role": "user", "content": "Continue without guidance"},
    ])

    with ThreadingHTTPServer(("127.0.0.1", 0), MessagesAPI) as server:
        server.model_requests = []
        listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        adapter = ClaudeAgentAdapter("wire-regression", run_guidance=True, query_timeout_seconds=20, options={
            "model": "claude-haiku-4-5",
            "system_prompt": "Preserve this base prompt.",
            "tools": [],
            "cwd": str(tmp_path),
            "env": {
                "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{server.server_port}",
                "ANTHROPIC_API_KEY": "local-provider-test-placeholder",
                "ANTHROPIC_AUTH_TOKEN": "",
                "ANTHROPIC_CUSTOM_HEADERS": "",
                "CLAUDE_CONFIG_DIR": config,
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL": "1",
                "CLAUDE_CODE_USE_BEDROCK": "",
                "CLAUDE_CODE_USE_FOUNDRY": "",
                "CLAUDE_CODE_USE_MANTLE": "",
                "CLAUDE_CODE_USE_VERTEX": "",
                "MAX_THINKING_TOKENS": "0",
                "NO_PROXY": "127.0.0.1,localhost",
            },
        })
        try:
            events_by_run = []
            for request in (initial, handback, clear):
                events = [event async for event in adapter.run(request, trusted_guidance=True)]
                assert events[-1].type == "RUN_FINISHED", events[-1]
                events_by_run.append(events)
        finally:
            await adapter.shutdown()
            server.shutdown()
            listener.join()

    first, continued, cleared = server.model_requests
    assert events_by_run[0][-1].outcome.pending_tool_call_ids == [TOOL_CALL_ID]
    assert [event.tool_call_id for event in events_by_run[1] if event.type == "TOOL_CALL_RESULT"] == [TOOL_CALL_ID]
    for request, expected in ((first, "A"), (continued, "B"), (cleared, None)):
        system = json.dumps(request["system"])
        history = json.dumps(request["messages"])
        assert "Preserve this base prompt." in system
        for generation in ("A", "B"):
            for prefix in ("WIRE_ROLE_", "WIRE_TOOLS_"):
                marker = prefix + generation
                assert system.count(marker) == int(generation == expected)
                assert marker not in history
    results = [
        block for message in continued["messages"] if isinstance(message["content"], list)
        for block in message["content"] if block["type"] == "tool_result"
    ]
    result, = results
    assert result["tool_use_id"] == TOOL_CALL_ID
    assert TOOL_RESULT in json.dumps(result["content"])
