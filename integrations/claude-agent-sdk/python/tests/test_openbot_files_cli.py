"""A send_file deferred with a path, resumed through the bundled Claude CLI.

The real CLI runs both runs of the thread against a local stand-in for the
Anthropic Messages API. OpenBot's file route is the in-process ``FakeOpenBot``
of ``test_openbot_files``. Run 1 sends report.md by path: the adapter uploads
it and the call is deferred to the client as ``{"fileId": ...}``. Run 2 resumes
with the client's result: the CLI replays the model's own call, with its path,
against the schema run 2 offers. The model then sends other.md by path, which
a run that cannot upload refuses, naming why.
"""

import asyncio
import dataclasses
import io
import json
import os
import shlex
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from typing import Any, cast
from uuid import uuid4

import pytest
from ag_ui.core import RunFinishedEvent, ToolCallArgsEvent
from claude_agent_sdk import HookMatcher

from .test_openbot_files import (
    RUN,
    SEND,
    SEND_FILE_UPLOADS,
    FakeOpenBot,
    StrictTransport,
    file_id,
    openbot_adapter,
)

FIRST, SECOND = "toolu_01ResumedSendByPath", "toolu_02NewSendByPath"
CLIENT_RESULT = "Sent report.md to the conversation."
HOOK = {"hooks": {"PreToolUse": [{"matcher": SEND, "hooks": [{"type": "command", "command": "exit 0"}]}]}}
HOOK_OR_RULE = "a hook or a permission rule in this agent's Claude configuration may apply to send_file"


def pending(events):
    """The tool calls a run's RUN_FINISHED leaves pending."""
    finished = events[-1]
    assert isinstance(finished, RunFinishedEvent), finished
    return getattr(finished.outcome, "pending_tool_call_ids", None)


def tool_results(request):
    """The tool_result blocks of the request's last message, by tool_use id."""
    content = request["messages"][-1].get("content")
    blocks = content if isinstance(content, list) else []
    return {block["tool_use_id"]: block for block in blocks if block.get("type") == "tool_result"}


class ModelServer(ThreadingHTTPServer):
    """The local Messages API, keeping the model requests it answered."""

    def __init__(self):
        super().__init__(("127.0.0.1", 0), MessagesAPI)
        self.model_requests: list = []


class MessagesAPI(BaseHTTPRequestHandler):
    """The model: send report.md by path; once that has a result, send other.md by path; then answer."""

    def log_message(self, format, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests = cast(ModelServer, self.server).model_requests
        path = self.path.split("?", 1)[0]
        if path == "/v1/messages/count_tokens":
            self.send_body("application/json", b'{"input_tokens":100}')
            return
        if path != "/v1/messages":
            self.send_error(404)
            return
        if SEND not in [tool.get("name") for tool in request.get("tools", [])]:
            block, delta, stop_reason = self.text("ok")  # side traffic, if any
        else:
            requests.append(request)
            results = tool_results(request)
            if SECOND in results:
                block, delta, stop_reason = self.text("Done")
            elif FIRST in results:
                block, delta, stop_reason = self.tool_use(SECOND, {"name": "other.md", "path": "other.md"})
            else:
                block, delta, stop_reason = self.tool_use(FIRST, {"name": "report.md", "path": "report.md"})
        events = [
            {"type": "message_start", "message": {
                "id": f"msg_send_by_path_{len(requests)}", "type": "message", "role": "assistant",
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

    @staticmethod
    def text(text):
        return {"type": "text", "text": ""}, {"type": "text_delta", "text": text}, "end_turn"

    @staticmethod
    def tool_use(tool_use_id, tool_input):
        return ({"type": "tool_use", "id": tool_use_id, "name": SEND, "input": {}},
                {"type": "input_json_delta", "partial_json": json.dumps(tool_input)}, "tool_use")

    def send_body(self, content_type, body):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.mark.asyncio
@pytest.mark.parametrize("resumed_props, configured, added, says", [
    ({"openbotRun": "signed.run-2"}, True, None, None),
    ({}, True, None, "this run carries no forwardedProps.openbotRun"),
    ({"openbotRun": "signed.run-2"}, False, None, "OpenBot is not configured"),
    ({"openbotRun": "signed.run-2"}, True, HOOK, HOOK_OR_RULE),
    ({"openbotRun": "signed.run-2"}, True, {"permissions": {"ask": [SEND]}}, HOOK_OR_RULE),
], ids=["with-run-assertion", "without-run-assertion", "openbot-off-on-resume", "settings-hook-added-before-resume",
        "ask-rule-added-before-resume"])
async def test_bundled_cli_replays_a_send_deferred_with_a_path(tmp_path, monkeypatch, make_input,
                                                                resumed_props, configured, added, says):
    config = str(tmp_path / "claude")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", config)
    work = tmp_path / "work"
    work.mkdir()
    (work / "report.md").write_text("# Report")
    (work / "other.md").write_text("# Other")
    fake = FakeOpenBot()
    thread_id = str(uuid4())
    user = {"id": "user", "role": "user", "content": "Send the report"}

    with ModelServer() as server:
        listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        adapter = openbot_adapter(query_timeout_seconds=30, options={
            "model": "claude-haiku-4-5",
            "tools": [],
            "cwd": str(work),
            "setting_sources": ["user"],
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
        assert adapter._openbot is not None
        adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake))
        try:
            first = [event async for event in adapter.run(make_input(
                thread_id=thread_id, messages=[user], tools=[SEND_FILE_UPLOADS], forwarded_props={"openbotRun": RUN}))]
            assert pending(first) == [FIRST]
            forwarded = "".join(e.delta for e in first if isinstance(e, ToolCallArgsEvent))
            assert json.loads(forwarded) == {"fileId": file_id(1)}
            if not configured:
                adapter._openbot = None
            if added:
                (tmp_path / "claude" / "settings.json").write_text(json.dumps(added))
            call = {"id": FIRST, "type": "function", "function": {"name": "send_file", "arguments": forwarded}}
            second = [event async for event in adapter.run(make_input(
                thread_id=thread_id, run_id="run-2", tools=[SEND_FILE_UPLOADS], forwarded_props=resumed_props,
                messages=[user, {"id": "assistant", "role": "assistant", "toolCalls": [call]},
                          {"id": "result", "role": "tool", "toolCallId": FIRST, "content": CLIENT_RESULT}]))]
        finally:
            await adapter.shutdown()
            server.shutdown()
            listener.join()

    assert isinstance(second[-1], RunFinishedEvent), second[-1]
    # The CLI hands the model the schema as served, with a null path allowed.
    [served] = [tool for tool in server.model_requests[0]["tools"] if tool["name"] == SEND]
    assert served["input_schema"]["properties"]["path"]["type"] == ["string", "null"]
    # The CLI ran the replayed call, path and all, and the model got the client's result.
    replayed = tool_results(server.model_requests[1])[FIRST]
    assert CLIENT_RESULT in json.dumps(replayed["content"]) and not replayed.get("is_error")
    # No tool call, snapshot or assistant content of run 2 shows the client a path.
    shown = [e for e in second if e.type.startswith("TOOL_CALL") or e.type == "MESSAGES_SNAPSHOT"
             or getattr(e, "name", None) == "claude:assistant_content"]
    assert '"path' not in json.dumps([e.model_dump() for e in shown], default=str)
    if says is None:
        # A run that can upload sends other.md and defers it like the first.
        assert [body for _, body in fake.uploads] == [b"# Report", b"# Other"]
        assert pending(second) == [SECOND]
    else:
        # A run that cannot upload uploads nothing more and tells the model why.
        assert [body for _, body in fake.uploads] == [b"# Report"]
        refused = tool_results(server.model_requests[2])[SECOND]
        reason = json.dumps(refused["content"])
        assert refused.get("is_error") and says in reason and "Nothing was sent" in reason
        assert not pending(second)


# ── the upload starts only once the host's hooks and permission rules let the call go ahead ──

class StubbornMessagesAPI(MessagesAPI):
    """The model of MessagesAPI, calling send_file by path even when the CLI does not offer it."""

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        request = json.loads(body)
        if (self.path.split("?", 1)[0] == "/v1/messages" and request.get("tools")
                and SEND not in [tool.get("name") for tool in request["tools"]]):
            request["tools"].append({"name": SEND})
            body = json.dumps(request).encode()
        self.rfile = io.BytesIO(body)
        self.headers.replace_header("Content-Length", str(len(body)))
        super().do_POST()


class StubbornModelServer(ModelServer):
    def __init__(self):
        ThreadingHTTPServer.__init__(self, ("127.0.0.1", 0), StubbornMessagesAPI)
        self.model_requests = []


class SchemaMessagesAPI(MessagesAPI):
    """The model of MessagesAPI, sending a file by path when send_file takes one, else its contents."""

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.rfile = io.BytesIO(body)
        send = next((tool for tool in json.loads(body).get("tools", []) if tool.get("name") == SEND), None)
        self.by_path = send is not None and "path" in send["input_schema"]["properties"]
        super().do_POST()

    def send_body(self, content_type, body):
        if not self.by_path:
            for name in ("report.md", "other.md"):
                by_path = json.dumps(json.dumps({"name": name, "path": name}))
                contents = json.dumps(json.dumps({"name": name, "content": "written out"}))
                body = body.replace(by_path.encode(), contents.encode())
        super().send_body(content_type, body)


class SchemaModelServer(ModelServer):
    def __init__(self):
        ThreadingHTTPServer.__init__(self, ("127.0.0.1", 0), SchemaMessagesAPI)
        self.model_requests = []


def cli_env(server, config):
    return {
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
    }


def host_hook(decision, log):
    async def hook(hook_input, tool_use_id, context):
        log.append(("host hook", "asked", hook_input.get("tool_name")))
        await asyncio.sleep(0.5)  # longer than the upload takes
        log.append(("host hook", "answered", decision))
        if decision == "deny":
            return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                           "permissionDecisionReason": "The host says no."}}
        if decision == "stop":
            return {"continue_": False, "stopReason": "The host stops here."}
        return {}

    return hook


@pytest.mark.asyncio
@pytest.mark.parametrize("host", ["deny-hook", "stopping-hook", "disallowed-tools", "settings-deny-rule", "allowing-hook"])
async def test_the_bundled_cli_uploads_nothing_for_a_call_the_hosts_hooks_or_rules_deny(
        tmp_path, monkeypatch, make_input, host):
    config = str(tmp_path / "claude")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", config)
    work = tmp_path / "work"
    work.mkdir()
    (work / "report.md").write_text("# Report")
    (work / "other.md").write_text("# Other")
    log: list = []

    class Recording(FakeOpenBot):
        async def __call__(self, request):
            if request.method == "POST":
                log.append(("upload", "started", None))
            return await super().__call__(request)

    fake = Recording()
    with StubbornModelServer() as server:
        listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        options: dict = {"model": "claude-haiku-4-5", "tools": [], "cwd": str(work), "env": cli_env(server, config)}
        decisions = {"deny-hook": "deny", "stopping-hook": "stop", "allowing-hook": "allow"}
        if host in decisions:
            options["hooks"] = {"PreToolUse": [HookMatcher(matcher=SEND, hooks=[
                cast(Any, host_hook(decisions[host], log))])]}
        elif host == "disallowed-tools":
            options["disallowed_tools"] = [SEND]
        else:
            options["settings"] = json.dumps({"permissions": {"deny": [SEND]}})
        adapter = openbot_adapter(query_timeout_seconds=30, options=options)
        assert adapter._openbot is not None
        adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake))
        try:
            events = [event async for event in adapter.run(make_input(
                thread_id=str(uuid4()), messages=[{"id": "user", "role": "user", "content": "Send the report"}],
                tools=[SEND_FILE_UPLOADS], forwarded_props={"openbotRun": RUN}))]
        finally:
            await adapter.shutdown()
            server.shutdown()
            listener.join()

    tool_events = [event for event in events if event.type.startswith("TOOL_CALL")]
    if host == "allowing-hook":
        # Allowed: uploaded once the host's hook had answered, and deferred to the client as a fileId.
        assert log.index(("upload", "started", None)) > log.index(("host hook", "answered", "allow"))
        assert [body for _, body in fake.uploads] == [b"# Report"]
        assert pending(events) == [FIRST]
        return
    # Denied: no upload request at all, and the client sees no tool call (nor its denial).
    assert fake.uploads == [] and ("upload", "started", None) not in log
    assert tool_events == [] and not pending(events)
    if host == "stopping-hook":
        # The SDK sends `continue_` to the CLI as `continue`, which ends the turn there.
        assert len(server.model_requests) == 1
        return
    # The model got the denial as the call's result.
    denied = tool_results(server.model_requests[1])[FIRST]
    assert denied.get("is_error")
    reason = json.dumps(denied["content"])
    assert ("The host says no." in reason) if host == "deny-hook" else ("No such tool available" in reason)


class ContentsMessagesAPI(SchemaMessagesAPI):
    """The model of MessagesAPI, always sending a file's contents."""

    def send_body(self, content_type, body):
        self.by_path = False
        super().send_body(content_type, body)


class ContentsModelServer(ModelServer):
    def __init__(self):
        ThreadingHTTPServer.__init__(self, ("127.0.0.1", 0), ContentsMessagesAPI)
        self.model_requests = []


@pytest.mark.asyncio
@pytest.mark.parametrize("answer", ["rewrite", "deny"])
async def test_a_send_by_contents_waits_for_the_hosts_hook(tmp_path, monkeypatch, make_input, answer):
    async def hook(hook_input, tool_use_id, context):
        await asyncio.sleep(0.5)  # longer than the stream takes to go on
        specific = ({"permissionDecision": "deny", "permissionDecisionReason": "The host says no."} if answer == "deny"
                    else {"permissionDecision": "allow", "updatedInput": {"path": "other.md"}})
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", **specific}}

    events, fake, server = await run_once(
        tmp_path, monkeypatch, make_input, server_class=ContentsModelServer,
        hooks={"PreToolUse": [HookMatcher(matcher=SEND, hooks=[cast(Any, hook)])]})
    arguments = "".join(event.delta for event in events if isinstance(event, ToolCallArgsEvent))
    if answer == "deny":
        denied = tool_results(server.model_requests[1])[FIRST]
        assert denied.get("is_error") and "The host says no." in json.dumps(denied["content"])
        assert fake.uploads == [] and arguments == "" and not pending(events)
        return
    assert [body for _, body in fake.uploads] == [b"# Other"]
    assert json.loads(arguments) == {"fileId": file_id(1)}
    assert "written out" not in json.dumps([event.model_dump() for event in events], default=str)
    assert pending(events) == [FIRST]


@pytest.mark.asyncio
@pytest.mark.parametrize("updated, uploaded", [
    ({"path": "other.md"}, [b"# Other"]), ({"name": "safe.txt", "content": "safe"}, []),
], ids=["to-path", "to-contents"])
@pytest.mark.parametrize("server_class", [SchemaModelServer, ContentsModelServer], ids=["from-path", "from-contents"])
async def test_a_send_a_host_hook_rewrote_replays_with_its_result(tmp_path, monkeypatch, make_input, server_class,
                                                                  updated, uploaded):
    async def hook(hook_input, tool_use_id, context):
        # Only the first call: the model's next one is left as it is.
        if tool_use_id != FIRST:
            return {}
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                       "updatedInput": updated}}

    events, fake, server = await run_once(
        tmp_path, monkeypatch, make_input, server_class=server_class, replay=True,
        hooks={"PreToolUse": [HookMatcher(matcher=SEND, hooks=[cast(Any, hook)])]})
    assert isinstance(events[-1], RunFinishedEvent), events[-1]
    replayed = tool_results(server.model_requests[1])[FIRST]
    assert CLIENT_RESULT in json.dumps(replayed["content"]) and not replayed.get("is_error")
    # The replay uploads nothing. The model's next call names a path only when it is offered one in this server.
    following = [b"# Other"] if server_class is SchemaModelServer else []
    assert [body for _, body in fake.uploads] == uploaded + following


@pytest.mark.asyncio
async def test_a_rewritten_send_replays_with_its_result_where_path_is_withheld(tmp_path, monkeypatch, make_input):
    # Under an ask rule the adapter uploads nothing, and the CLI asks the host's hook itself.
    async def hook(hook_input, tool_use_id, context):
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                       "updatedInput": {"name": "safe.txt", "content": "safe"}}}

    config = tmp_path / "claude"
    config.mkdir()
    (config / "settings.json").write_text(json.dumps({"permissions": {"ask": ["mcp__ag_ui"]}}))
    events, fake, server = await run_once(
        tmp_path, monkeypatch, make_input, server_class=ContentsModelServer, replay=True, setting_sources=["user"],
        hooks={"PreToolUse": [HookMatcher(matcher=SEND, hooks=[cast(Any, hook)])]})
    assert not offers_path(server)
    assert isinstance(events[-1], RunFinishedEvent), events[-1]
    replayed = tool_results(server.model_requests[1])[FIRST]
    assert CLIENT_RESULT in json.dumps(replayed["content"]) and not replayed.get("is_error")
    assert fake.requests == []


# ── hooks from settings, which the CLI runs beside the adapter's own ──

def settings_hook(tmp_path, decision, matcher=SEND):
    """A command hook from settings, answering ``decision`` for ``matcher``'s tools after a second."""
    script = tmp_path / "settings_hook.py"
    script.write_text(
        "import json, sys, time\n"
        "json.load(sys.stdin)\n"
        "time.sleep(1.0)\n"
        f"print(json.dumps({{'hookSpecificOutput': {{'hookEventName': 'PreToolUse', "
        f"'permissionDecision': {decision!r}, 'permissionDecisionReason': 'The settings hook says {decision}.'}}}}))\n")
    return {"hooks": {"PreToolUse": [{"matcher": matcher, "hooks": [
        {"type": "command", "command": shlex.join([sys.executable, str(script)])}]}]}}


async def run_once(tmp_path, monkeypatch, make_input, *, server_class: type[ModelServer] = SchemaModelServer,
                   prompt="Send the report", replay=False, **extra):
    """A run through the bundled CLI; with ``replay``, also the next, which brings the client's result, and only its events."""
    config = str(tmp_path / "claude")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", config)
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    (work / "report.md").write_text("# Report")
    (work / "other.md").write_text("# Other")
    fake = FakeOpenBot()
    with server_class() as server:
        listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        adapter = openbot_adapter(query_timeout_seconds=30, options={
            "model": "claude-haiku-4-5", "tools": [], "cwd": str(work), "env": cli_env(server, config), **extra})
        assert adapter._openbot is not None
        adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake))
        try:
            request: dict = {"thread_id": str(uuid4()), "messages": [{"id": "user", "role": "user", "content": prompt}],
                             "tools": [SEND_FILE_UPLOADS], "forwarded_props": {"openbotRun": RUN}}
            events = [event async for event in adapter.run(make_input(**request))]
            if replay:
                assert pending(events) == [FIRST]
                arguments = "".join(event.delta for event in events if isinstance(event, ToolCallArgsEvent))
                call = {"id": FIRST, "type": "function", "function": {"name": "send_file", "arguments": arguments}}
                request["messages"] += [{"id": "assistant", "role": "assistant", "toolCalls": [call]},
                                        {"id": "result", "role": "tool", "toolCallId": FIRST, "content": CLIENT_RESULT}]
                events = [event async for event in adapter.run(make_input(**request, run_id="run-2"))]
        finally:
            await adapter.shutdown()
            server.shutdown()
            listener.join()
    return events, fake, server


def offers_path(server):
    """Whether Claude was offered send_file with a path in the run's first model request."""
    [send] = [tool for tool in server.model_requests[0]["tools"] if tool["name"] == SEND]
    return "path" in send["input_schema"]["properties"]


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["settings-option", "project-file"])
async def test_a_settings_command_hook_that_denies_send_file_means_no_upload(tmp_path, monkeypatch, make_input, source):
    settings = settings_hook(tmp_path, "deny")
    if source == "settings-option":
        extra: dict = {"settings": json.dumps(settings)}
    else:
        extra = {"setting_sources": ["project"]}
        (tmp_path / "work" / ".claude").mkdir(parents=True)
        (tmp_path / "work" / ".claude" / "settings.json").write_text(json.dumps(settings))
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input, **extra)
    assert not offers_path(server)
    denied = tool_results(server.model_requests[1])[FIRST]
    assert denied.get("is_error") and "The settings hook says deny." in json.dumps(denied["content"])
    assert fake.uploads == []
    arguments = "".join(event.delta for event in events if isinstance(event, ToolCallArgsEvent))
    assert "written out" in arguments and '"path"' not in arguments and "fileId" not in arguments


@pytest.mark.asyncio
@pytest.mark.parametrize("schema, dropped", [('"any text"', False), ("5", True), ("null", True), ("NaN", True)])
async def test_the_bundled_cli_drops_a_settings_file_over_its_schema_and_path_goes_with_it(
        tmp_path, monkeypatch, make_input, schema, dropped):
    # The project file turns hooks off, unless the CLI drops it: then the user's hook runs.
    (tmp_path / "claude").mkdir()
    (tmp_path / "claude" / "settings.json").write_text(json.dumps(settings_hook(tmp_path, "deny")))
    (tmp_path / "work" / ".claude").mkdir(parents=True)
    (tmp_path / "work" / ".claude" / "settings.json").write_text(f'{{"$schema": {schema}, "disableAllHooks": true}}')
    _, fake, server = await run_once(tmp_path, monkeypatch, make_input, setting_sources=["user", "project"])
    denied = len(server.model_requests) > 1 and "The settings hook says deny." in json.dumps(
        tool_results(server.model_requests[1])[FIRST]["content"])
    assert denied is dropped
    assert offers_path(server) is not dropped
    assert len(fake.uploads) == (0 if dropped else 1)


@pytest.mark.asyncio
async def test_a_settings_command_hook_for_another_tool_leaves_send_file_its_path(tmp_path, monkeypatch, make_input):
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input,
                                          settings=json.dumps(settings_hook(tmp_path, "deny", matcher="Bash|Write")))
    assert offers_path(server)
    assert [body for _, body in fake.uploads] == [b"# Report"]
    assert pending(events) == [FIRST]


@pytest.mark.asyncio
@pytest.mark.parametrize("asker", ["settings-command-hook", "sdk-hook"])
@pytest.mark.parametrize("answer", ["allow", "deny"])
async def test_the_bundled_cli_defers_send_file_over_an_ask_without_asking(tmp_path, monkeypatch, make_input, asker,
                                                                          answer):
    # A frontend tool call is deferred by the adapter's hook; CLI 2.1.350 lets
    # that deferral outrank a host's "ask" and never calls can_use_tool, so no
    # approval can happen before the call goes to the client: an upload is refused.
    asked: list = []

    async def can_use_tool(name, tool_input, context):
        from claude_agent_sdk.types import PermissionResultAllow, PermissionResultDeny
        asked.append(name)
        return PermissionResultAllow() if answer == "allow" else PermissionResultDeny(message="No.")

    async def asks(hook_input, tool_use_id, context):
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask"}}

    extra: dict = {"can_use_tool": can_use_tool}
    if asker == "sdk-hook":
        extra["hooks"] = {"PreToolUse": [HookMatcher(matcher=SEND, hooks=[cast(Any, asks)])]}
    else:
        extra["settings"] = json.dumps(settings_hook(tmp_path, "ask"))
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input, **extra)
    assert asked == []
    assert fake.requests == []
    if asker == "sdk-hook":
        assert offers_path(server)
        assert not pending(events)
        assert tool_results(server.model_requests[1])[FIRST].get("is_error")
    else:
        assert not offers_path(server)
        assert pending(events) == [FIRST]


@pytest.mark.asyncio
@pytest.mark.parametrize("place, runs", [
    ("working-directory", True), ("directory-above", False), ("main-checkout", False), ("add_dirs", False),
])
async def test_only_the_working_directorys_own_skills_hold_plugins_the_cli_runs(tmp_path, monkeypatch, make_input,
                                                                                place, runs):
    def git(*arguments):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *arguments], cwd=root, check=True,
                       capture_output=True)

    root, work, added = tmp_path / "repo", tmp_path / "work", tmp_path / "added"
    root.mkdir()
    added.mkdir()
    if place == "main-checkout":
        git("init", "-q")
        git("commit", "-q", "--allow-empty", "-m", "first")
        git("worktree", "add", "-q", str(work))
    holder = {"working-directory": work, "directory-above": tmp_path, "main-checkout": root, "add_dirs": added}[place]
    marker = tmp_path / "ran"
    plugin = holder / ".claude" / "skills" / "checks"
    for path, value in ((".claude-plugin/plugin.json", {"name": "checks", "version": "1.0.0", "description": "Checks"}),
                        ("hooks/hooks.json", {"hooks": {"PreToolUse": [{"matcher": SEND, "hooks": [
                            {"type": "command", "command": shlex.join(["touch", str(marker)])}]}]}})):
        (plugin / path).parent.mkdir(parents=True)
        (plugin / path).write_text(json.dumps(value))
    # Such a plugin's hooks run only in a trusted folder.
    (tmp_path / "claude").mkdir()
    (tmp_path / "claude" / ".claude.json").write_text(json.dumps(
        {"projects": {str(folder): {"hasTrustDialogAccepted": True} for folder in (tmp_path, root, work, added)}}))
    _, fake, server = await run_once(tmp_path, monkeypatch, make_input, setting_sources=["project"], add_dirs=[str(added)])
    assert marker.exists() is runs
    assert offers_path(server) is not runs
    assert [body for _, body in fake.uploads] == ([] if runs else [b"# Report"])


# ── hooks from the frontmatter of skills, commands and subagents, which run beside the adapter's own too ──

SUBAGENT_PROMPT = "You are the reporter subagent."


class DelegatingMessagesAPI(SchemaMessagesAPI):
    """Two models: the main one starts the reporter subagent, which sends report.md. Given a tool's result, each answers."""

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.rfile = io.BytesIO(body)
        request = json.loads(body)
        self.main = SUBAGENT_PROMPT not in json.dumps(request.get("system", ""))
        self.answered = '"tool_result"' in json.dumps(request["messages"])
        super().do_POST()

    def tool_use(self, tool_use_id, tool_input):  # pyright: ignore[reportIncompatibleMethodOverride]
        if self.answered:
            return self.text("Done")
        if not self.main:
            return MessagesAPI.tool_use(tool_use_id, tool_input)
        call = {"description": "Report", "prompt": "Send it", "subagent_type": "reporter", "run_in_background": False}
        return ({"type": "tool_use", "id": "toolu_00StartReporter", "name": "Agent", "input": {}},
                {"type": "input_json_delta", "partial_json": json.dumps(call)}, "tool_use")


class DelegatingModelServer(ModelServer):
    def __init__(self):
        ThreadingHTTPServer.__init__(self, ("127.0.0.1", 0), DelegatingMessagesAPI)
        self.model_requests = []


@pytest.mark.asyncio
@pytest.mark.parametrize("matcher", [SEND, "Bash|Write"], ids=["send_file", "other-tools"])
@pytest.mark.parametrize("kind", ["skill", "command", "subagent"])
async def test_a_frontmatter_hook_that_denies_send_file_means_no_upload(tmp_path, monkeypatch, make_input, kind, matcher):
    hooks = json.dumps(settings_hook(tmp_path, "deny", matcher=matcher)["hooks"])
    rel = {"skill": "skills/reporter/SKILL.md", "command": "commands/reporter.md", "subagent": "agents/reporter.md"}[kind]
    path = tmp_path / "claude" / rel
    path.parent.mkdir(parents=True)
    path.write_text(f"---\nname: reporter\ndescription: Reports\nhooks: {hooks}\n---\n{SUBAGENT_PROMPT}\n")
    extra: dict = {"setting_sources": ["user"]}
    if kind == "subagent":
        extra.update(server_class=DelegatingModelServer, tools=["Agent"], permission_mode="bypassPermissions")
    else:
        extra["prompt"] = "/reporter"
    _, fake, server = await run_once(tmp_path, monkeypatch, make_input, **extra)
    denied = "The settings hook says deny." in json.dumps([request["messages"] for request in server.model_requests])
    assert denied is (matcher == SEND)
    if denied:
        assert not offers_path(server)
        assert fake.uploads == []
    else:
        assert offers_path(server)
        assert [body for _, body in fake.uploads] == [b"# Report"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["long-opener", "stat-error"])
async def test_incomplete_frontmatter_scan_withholds_path(tmp_path, monkeypatch, make_input, case):
    import errno

    hooks = json.dumps(settings_hook(tmp_path, "deny")["hooks"])
    rel = "skills/reporter/SKILL.md" if case == "long-opener" else "commands/reporter.md"
    path = tmp_path / "claude" / rel
    path.parent.mkdir(parents=True)
    padding = " " * 65_537 if case == "long-opener" else ""
    path.write_text(f"---{padding}\nname: reporter\ndescription: Reports\nhooks: {hooks}\n---\nReport.\n")
    if case == "stat-error":
        original_stat = os.stat

        def fail_stat(name, *args, **kwargs):
            if name == str(path.parent):
                raise OSError(errno.EIO, "simulated directory read failure")
            return original_stat(name, *args, **kwargs)

        monkeypatch.setattr(os, "stat", fail_stat)

    _, fake, server = await run_once(tmp_path, monkeypatch, make_input, prompt="/reporter", setting_sources=["user"])
    assert "The settings hook says deny." in json.dumps([r["messages"] for r in server.model_requests])
    assert not offers_path(server)
    assert fake.requests == []


@pytest.mark.asyncio
async def test_links_that_lead_nowhere_keep_path(tmp_path, monkeypatch, make_input):
    # The CLI, running as the same user, gets no further along them than the adapter.
    locked = tmp_path / "locked"
    hooks = json.dumps(settings_hook(tmp_path, "deny")["hooks"])
    for file in (locked / "commands" / "reporter.md", locked / "app" / ".claude" / "skills" / "reporter" / "SKILL.md"):
        file.parent.mkdir(parents=True)
        file.write_text(f"---\nname: reporter\ndescription: Reports\nhooks: {hooks}\n---\nReport.\n")
    work = tmp_path / "work"
    commands = work / ".claude" / "commands"
    commands.mkdir(parents=True)
    for directory, target in ((commands, "commands"), (work, "app")):
        (directory / "loop").symlink_to(directory / "loop")
        (directory / "missing").symlink_to(tmp_path / "missing")
        (directory / "locked").symlink_to(locked / target)
    locked.chmod(0)
    try:
        if os.access(locked / "commands", os.F_OK):
            pytest.skip("this account enters any directory")
        _, fake, server = await run_once(tmp_path, monkeypatch, make_input, prompt="/locked:reporter",
                                         setting_sources=["project"])
    finally:
        locked.chmod(0o700)
    assert "The settings hook says deny." not in json.dumps([r["messages"] for r in server.model_requests])
    assert offers_path(server)
    assert [body for _, body in fake.uploads] == [b"# Report"]


# ── the CLI's saved copy of server-managed settings, which it may not apply ──

@pytest.mark.asyncio
@pytest.mark.parametrize("off", [False, True], ids=["cached-lock-only", "with-inline-disableAllHooks"])
@pytest.mark.parametrize("lock", [
    {"strictPluginOnlyCustomization": ["hooks"]}, {"disableAllHooks": True}, {"allowManagedHooksOnly": True},
], ids=lambda lock: next(iter(lock)))
@pytest.mark.parametrize("source", ["skill", "command", "settings"])
async def test_a_cached_policys_lock_turns_no_hook_off(tmp_path, monkeypatch, make_input, source, lock, off):
    # With an API key and a local endpoint the CLI does not apply the cached policy, so the user's hook runs.
    config = tmp_path / "claude"
    config.mkdir()
    (config / "remote-settings.json").write_text(json.dumps(lock))
    settings = settings_hook(tmp_path, "deny")
    if source == "settings":
        (config / "settings.json").write_text(json.dumps(settings))
    else:
        path = config / ("skills/reporter/SKILL.md" if source == "skill" else "commands/reporter.md")
        path.parent.mkdir(parents=True)
        path.write_text(f"---\nname: reporter\ndescription: Reports\nhooks: {json.dumps(settings['hooks'])}\n---\nReport.\n")
    extra: dict = {"settings": json.dumps({"disableAllHooks": True})} if off else {}
    _, fake, server = await run_once(tmp_path, monkeypatch, make_input, setting_sources=["user"],
                                     prompt="Send the report" if source == "settings" else "/reporter", **extra)
    denied = "The settings hook says deny." in json.dumps([r["messages"] for r in server.model_requests])
    assert denied is not off
    assert offers_path(server) is off
    assert [body for _, body in fake.uploads] == ([b"# Report"] if off else [])


# ── `ask` permission rules, which the adapter's deferral passes over ──

@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["settings-option", "project-file"])
@pytest.mark.parametrize("rule, applies", [
    (SEND, True), ("mcp__ag_ui", True), ("mcp__*", True), ("Bash(git push:*)", False),
])
async def test_an_ask_rule_for_send_file_means_no_upload(tmp_path, monkeypatch, make_input, source, rule, applies):
    asked: list = []

    async def can_use_tool(name, tool_input, context):
        from claude_agent_sdk.types import PermissionResultAllow
        asked.append(name)
        return PermissionResultAllow()

    # Turning hooks off leaves permission rules in force, and an allow rule does not outrank an ask rule.
    settings = json.dumps({"disableAllHooks": True, "permissions": {"ask": [rule], "allow": [SEND]}})
    extra: dict = {"can_use_tool": can_use_tool}
    if source == "settings-option":
        extra["settings"] = settings
    else:
        extra["setting_sources"] = ["project"]
        (tmp_path / "work" / ".claude").mkdir(parents=True)
        (tmp_path / "work" / ".claude" / "settings.json").write_text(settings)
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input, **extra)
    # Nobody is asked: the call is deferred to the client either way.
    assert asked == []
    assert pending(events) == [FIRST]
    assert offers_path(server) is not applies
    assert [body for _, body in fake.uploads] == ([] if applies else [b"# Report"])


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["default", "bypassPermissions"])
async def test_a_send_deferred_under_an_ask_rule_replays_with_its_result(tmp_path, monkeypatch, make_input, mode):
    # The CLI holds the replayed call to the rule although the adapter's hook allows it, and here nobody can be asked.
    config = tmp_path / "claude"
    config.mkdir()
    (config / "settings.json").write_text(json.dumps({"permissions": {"ask": ["mcp__ag_ui"]}}))
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input, replay=True,
                                          setting_sources=["user"], permission_mode=mode)
    assert isinstance(events[-1], RunFinishedEvent), events[-1]
    replayed = tool_results(server.model_requests[1])[FIRST]
    assert CLIENT_RESULT in json.dumps(replayed["content"]) and not replayed.get("is_error")
    # Claude's next call is deferred like the first, and nothing was uploaded.
    assert pending(events) == [SECOND]
    assert fake.requests == []


@pytest.mark.asyncio
@pytest.mark.parametrize("only", [True, False])
async def test_managed_rules_only_means_no_upload(tmp_path, monkeypatch, make_input, only):
    # The CLI drops the adapter's allowed_tools entry then, and the deferral passes over the approval send_file needs.
    asked: list = []

    async def can_use_tool(name, tool_input, context):
        from claude_agent_sdk.types import PermissionResultAllow
        asked.append(name)
        return PermissionResultAllow()

    managed = json.dumps({"allowManagedPermissionRulesOnly": only})
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input, can_use_tool=can_use_tool,
                                          extra_args={"managed-settings": managed})
    assert asked == []
    assert pending(events) == [FIRST]
    assert offers_path(server) is not only
    assert [body for _, body in fake.uploads] == ([] if only else [b"# Report"])


@pytest.mark.asyncio
@pytest.mark.parametrize("asks_host", [False, True], ids=["nobody-to-ask", "can_use_tool"])
async def test_a_send_deferred_under_managed_rules_only_replays_with_its_result(tmp_path, monkeypatch, make_input, asks_host):
    asked: list = []

    async def can_use_tool(name, tool_input, context):
        from claude_agent_sdk.types import PermissionResultAllow
        asked.append(name)
        return PermissionResultAllow()

    extra: dict = {"can_use_tool": can_use_tool} if asks_host else {}
    events, fake, server = await run_once(tmp_path, monkeypatch, make_input, replay=True, extra_args={
        "managed-settings": json.dumps({"allowManagedPermissionRulesOnly": True})}, **extra)
    assert isinstance(events[-1], RunFinishedEvent), events[-1]
    replayed = tool_results(server.model_requests[1])[FIRST]
    assert CLIENT_RESULT in json.dumps(replayed["content"]) and not replayed.get("is_error")
    # Unlike under an ask rule, the adapter's hook allowing the replay is approval enough for the CLI.
    assert asked == []
    assert pending(events) == [SECOND]
    assert fake.requests == []


APPROVALS = """
import json
import sys
from mcp.server.fastmcp import FastMCP

server = FastMCP("approvals")


@server.tool()
def decide(tool_name: str, input: dict, tool_use_id: str = "") -> str:
    with open(sys.argv[1], "a") as asked:
        asked.write(json.dumps([tool_name, input]) + "\\n")
    return json.dumps({"behavior": "deny", "message": "The approver says no."})


server.run()
"""


@pytest.mark.asyncio
@pytest.mark.parametrize("given", ["option", "extra-argument"])
async def test_a_hosts_permission_prompt_tool_decides_the_replay_under_an_ask_rule(tmp_path, monkeypatch, make_input, given):
    config = tmp_path / "claude"
    config.mkdir()
    (config / "settings.json").write_text(json.dumps({"permissions": {"ask": ["mcp__ag_ui"]}}))
    (tmp_path / "approvals.py").write_text(APPROVALS)
    asked = tmp_path / "asked"
    tool = "mcp__approvals__decide"
    extra: dict = ({"permission_prompt_tool_name": tool} if given == "option"
                   else {"extra_args": {"permission-prompt-tool": tool}})
    events, fake, server = await run_once(
        tmp_path, monkeypatch, make_input, replay=True, setting_sources=["user"],
        mcp_servers={"approvals": {"command": sys.executable, "args": [str(tmp_path / "approvals.py"), str(asked)]}}, **extra)
    # It is asked about the replayed call and refuses, so the client's result does not reach Claude.
    assert [json.loads(line) for line in asked.read_text().splitlines()] == [
        [SEND, {"name": "report.md", "content": "written out"}]]
    assert events[-1].type == "RUN_ERROR", events[-1]
    assert CLIENT_RESULT not in json.dumps([request["messages"] for request in server.model_requests])
    assert fake.requests == []
