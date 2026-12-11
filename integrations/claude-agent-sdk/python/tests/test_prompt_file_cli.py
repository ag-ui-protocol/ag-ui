"""A prompt file plus the run's context reaches the model through the bundled Claude CLI."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from ag_ui_claude_sdk import ClaudeAgentAdapter, prompt_files

# Over Linux's 128 KiB limit on one command-line argument (MAX_ARG_STRLEN).
LARGE = 160 * 1024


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
        self.server.model_requests.append(request)
        events = [
            {"type": "message_start", "message": {
                "id": f"msg_prompt_file_{len(self.server.model_requests)}", "type": "message",
                "role": "assistant", "model": request["model"], "content": [], "stop_reason": None,
                "stop_sequence": None, "usage": {"input_tokens": 100, "output_tokens": 1},
            }},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Done"}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None},
             "usage": {"output_tokens": 1}},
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


def _options(tmp_path, port, config):
    return {
        "model": "claude-haiku-4-5",
        "system_prompt": {"type": "file", "path": "prompt.md"},
        "tools": [],
        "cwd": str(tmp_path),
        "env": {
            "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}",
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
    }


@pytest.mark.asyncio
async def test_large_prompt_file_and_context_reach_the_model(tmp_path, monkeypatch, make_input):
    config = str(tmp_path / "claude")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", config)
    source = tmp_path / "prompt.md"
    body = "PROMPT_FILE_START\n" + "x" * LARGE + "\nPROMPT_FILE_END"
    source.write_text(body, encoding="utf-8")
    request = make_input(thread_id=str(uuid4()), messages=[
        {"id": "user", "role": "user", "content": "Say done"},
    ], context=[{"description": "Person", "value": "CONTEXT_MARKER"}])

    with ThreadingHTTPServer(("127.0.0.1", 0), MessagesAPI) as server:
        server.model_requests = []
        listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        adapter = ClaudeAgentAdapter("prompt-file", query_timeout_seconds=30,
                                     options=_options(tmp_path, server.server_port, config))
        try:
            events = [event async for event in adapter.run(request)]
            assert events[-1].type == "RUN_FINISHED", events[-1]
            worker_options = adapter._workers[request.thread_id]["worker"]._options
            assert worker_options.system_prompt["type"] == "file"
            worker_prompt = worker_options.system_prompt["path"]
            assert prompt_files.owned_path(worker_options) == worker_prompt
            assert os.path.exists(worker_prompt)
        finally:
            await adapter.shutdown()
            server.shutdown()
            listener.join()

    assert server.model_requests, "the CLI never reached the model"
    system = json.dumps(server.model_requests[-1]["system"])
    assert "PROMPT_FILE_START" in system
    assert "PROMPT_FILE_END" in system
    assert "CONTEXT_MARKER" in system
    # The adapter's file is gone once its worker stopped; the caller's file is untouched.
    assert not os.path.exists(worker_prompt)
    assert source.read_text(encoding="utf-8") == body


@pytest.mark.asyncio
async def test_large_prompt_file_and_refreshed_guidance_reach_the_model(tmp_path, monkeypatch, make_input):
    config = str(tmp_path / "claude")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", config)
    source = tmp_path / "prompt.md"
    body = "PROMPT_FILE_START\n" + "x" * LARGE + "\nPROMPT_FILE_END"
    source.write_text(body, encoding="utf-8")
    thread_id = str(uuid4())
    first = make_input(thread_id=thread_id, run_id="first", messages=[
        {"id": "standing-role:bot", "role": "system", "content": "WIRE_ROLE_A"},
        {"id": "user-1", "role": "user", "content": "Say done"},
    ])
    changed = make_input(thread_id=thread_id, run_id="changed", messages=[
        {"id": "user-2", "role": "user", "content": "Say done again"},
    ], context=[{"description": "OpenBot standing role", "value": "WIRE_ROLE_B"}])
    cleared = make_input(thread_id=thread_id, run_id="cleared", messages=[
        {"id": "user-3", "role": "user", "content": "And once more"},
    ])

    with ThreadingHTTPServer(("127.0.0.1", 0), MessagesAPI) as server:
        server.model_requests = []
        listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        adapter = ClaudeAgentAdapter("prompt-file-guidance", run_guidance=True, query_timeout_seconds=30,
                                     options=_options(tmp_path, server.server_port, config))
        try:
            for request in (first, changed, cleared):
                events = [event async for event in adapter.run(request, trusted_guidance=True)]
                assert events[-1].type == "RUN_FINISHED", events[-1]
        finally:
            await adapter.shutdown()
            server.shutdown()
            listener.join()

    assert len(server.model_requests) == 3, "the CLI did not reach the model on every run"
    for request, current in zip(server.model_requests, ("A", "B", None)):
        system = json.dumps(request["system"])
        assert "PROMPT_FILE_START" in system and "PROMPT_FILE_END" in system
        for generation in ("A", "B"):
            assert system.count(f"WIRE_ROLE_{generation}") == int(generation == current)
    assert source.read_text(encoding="utf-8") == body
    assert prompt_files._owned == set()
