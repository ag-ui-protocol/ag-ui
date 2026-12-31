"""Files with OpenBot: send_file by path (upload, then send by fileId), and downloading an attachment.

OpenBot is faked with an in-process transport (``FakeOpenBot``) built from the
shared contract fixture, ``fixtures/openbot_files_contract.json``, which
mirrors OpenBot's file routes and its send_file tool. Nothing leaves the
process. Adapter behaviour is driven through ``ClaudeAgentAdapter.run`` with a
fake Claude CLI (``fake_cli``) that runs the PreToolUse hooks the adapter
registered and derives deferral and denial from what they return.
"""

import asyncio
import contextlib
import dataclasses
import errno
import gzip
import json
import logging
import os
import socket
import stat
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import time
import types
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote, unquote

import httpx
import jsonschema
import pytest
from jsonschema.validators import validator_for

from ag_ui.core import CustomEvent, EventType, RunFinishedEvent, RunFinishedSuccessOutcome, Tool, ToolCallStartEvent
from claude_agent_sdk import (
    AssistantMessage,
    HookMatcher,
    ResultMessage,
    SystemMessage,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)
from claude_agent_sdk.types import StreamEvent

import ag_ui_claude_sdk.adapter as adapter_module
import ag_ui_claude_sdk.openbot_files as openbot_files
from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
from ag_ui_claude_sdk.openbot_files import (
    DOWNLOAD_FULL_NAME,
    MAX_NAME_BYTES,
    SEND_FILE_HOOK_MARGIN_SECONDS,
    SEND_FILE_WAIT_SECONDS,
    UNREADABLE_ARGUMENTS,
    FileRefused,
    FileSender,
    OpenBotConnection,
    _name_from_disposition,
    _safe_name,
    _ThreadFd,
    create_download_tool,
    download_attachment,
    offers_file_id,
    run_assertion_of,
    send_file_tool_def,
    upload_name,
)

from .conftest import aiter, stream_event

CONTRACT = json.loads((Path(__file__).parent / "fixtures" / "openbot_files_contract.json").read_text(encoding="utf-8"))
HEADERS = CONTRACT["headers"]
FILES = CONTRACT["upload"]["path"]
SEND_FILE_UPLOADS = CONTRACT["sendFileTool"]["uploads"]
SEND_FILE_CONTENTS = CONTRACT["sendFileTool"]["contents"]
UPLOADS_SCHEMA = SEND_FILE_UPLOADS["parameters"]

TOKEN = "obot_agt_test-token"
RUN = "signed.run-assertion_1"
SEND = "mcp__ag_ui__send_file"


def file_id(number: int) -> str:
    return f"00000000-0000-4000-8000-{number:012d}"


def problem_response(problem: dict, **headers) -> httpx.Response:
    return httpx.Response(problem["status"], content=json.dumps(problem).encode(),
                          headers={"content-type": CONTRACT["upload"]["problemContentType"], **headers})


def disposition(name: str) -> bytes:
    """The header OpenBot's ``contentDispositionFilename`` builds, as the raw bytes it sends.

    Control characters become ``_`` in both parameters. The quoted fallback escapes ``\\`` and
    ``"``, folds only code points above U+00FF to ``_`` and is sent as raw Latin-1. ``filename*``
    is ``encodeURIComponent`` with ``'()*`` escaped as well.
    """
    safe = "".join("_" if ord(ch) < 0x20 or ch == "\x7f" else ch for ch in name)
    escaped = safe.replace("\\", "\\\\").replace('"', '\\"')
    fallback = "".join("_" if ord(ch) > 0xFF else ch for ch in escaped)
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(safe, safe='!~')}".encode("latin-1")


def fallback_only(header: bytes) -> bytes:
    """``header`` with its ``filename*`` parameter cut off, leaving OpenBot's quoted fallback."""
    return header.split(b"; filename*=", 1)[0]


async def streamed(data: bytes, chunk: int = 3):
    """A body streamed as the network streams it, in small chunks."""
    for start in range(0, len(data), chunk):
        yield data[start:start + chunk]


class FakeOpenBot:
    """OpenBot's file route as the contract describes it, recording what it was sent."""

    def __init__(self, attachments=None, *, upload_status=None, upload_body=None, refuse=None, before_read=None,
                 hang=False, largest_file=None, reads_up_to=None, token=TOKEN, whole_up_to=None):
        self.requests = []
        self.uploads = []
        self.downloads = []
        self.attachments = attachments or {}
        self.upload_status = upload_status or CONTRACT["upload"]["success"]["status"]
        self.upload_body = upload_body
        self.refuse = refuse
        self.before_read = before_read
        self.hang = hang
        self.largest_file = largest_file
        self.reads_up_to = reads_up_to or CONTRACT["upload"]["tooLargeForAny"]["readsUpToBytes"]
        self.drained = []
        self.token = token
        self.whole_up_to = whole_up_to or CONTRACT["download"]["contentLengthUpToBytes"]
        self.cancelled = False

    def _proved(self, request) -> bool:
        return request.headers.get(HEADERS["agentToken"]) == self.token and bool(request.headers.get(HEADERS["run"]))

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append((request.method, request.url.raw_path))
        if request.url.path == FILES and request.method == "POST":
            declared = int(request.headers.get("content-length") or 0)
            if self.largest_file is not None and declared > self.largest_file:
                # Larger than any file OpenBot takes. As OpenBot's front door does: a proved
                # caller's body is read to its end first, so a client that writes the whole body
                # before reading gets the 413; one from an unproved caller, or one past what
                # OpenBot reads, is answered unread and the connection closed, which such a client
                # (httpx) sees as the connection ending, never as the 413.
                if not self._proved(request) or declared > self.reads_up_to:
                    raise httpx.ReadError("")
                self.drained.append(len(await request.aread()))
                return problem_response(CONTRACT["upload"]["tooLargeForAny"]["problem"])
            if not self._proved(request):
                return problem_response(next(p for p in CONTRACT["upload"]["refusals"] if p["status"] == 401))
            if self.hang:
                try:
                    await asyncio.sleep(2)  # far past the test's wait; bounded so a regression fails, not hangs
                except asyncio.CancelledError:
                    self.cancelled = True
                    raise
            if self.before_read:
                self.before_read()
            body = await request.aread()
            self.uploads.append((dict(request.headers), body))
            if self.refuse is not None:
                return problem_response(self.refuse)
            if self.upload_body is not None:
                return httpx.Response(self.upload_status, json=self.upload_body)
            success = CONTRACT["upload"]["success"]
            return httpx.Response(self.upload_status, headers=success["headers"], json={
                **success["body"],
                "fileId": file_id(len(self.uploads)),
                "name": unquote(request.headers[HEADERS["fileName"]]),
                "sizeBytes": len(body),
            })
        if request.url.path.startswith(FILES + "/"):
            if request.method != "GET":
                return httpx.Response(CONTRACT["download"]["head"]["status"],
                                      headers={"allow": CONTRACT["download"]["head"]["allow"]})
            self.downloads.append(dict(request.headers))
            if not self._proved(request):
                return problem_response(next(p for p in CONTRACT["download"]["refusals"] if p["status"] == 401))
            attachment_id = request.url.path.rsplit("/", 1)[-1]
            if attachment_id not in self.attachments:
                return problem_response(CONTRACT["download"]["refusals"][0])
            name, data = self.attachments[attachment_id]
            headers = {**CONTRACT["download"]["success"]["headers"], "content-disposition": disposition(name)}
            if len(data) <= self.whole_up_to:
                headers["content-length"] = str(len(data))
            return httpx.Response(200, content=streamed(data), headers=headers)
        return httpx.Response(404)


class StrictTransport(httpx.AsyncBaseTransport):
    """Like ``httpx.MockTransport``, but the handler reads the request body
    itself, so it can answer before reading it, as a server refusing early does.

    A body the handler did read is then checked against its Content-Length, as
    a real HTTP/1.1 transport would have refused to send it. The check runs
    after the handler (it is post hoc), so ``FakeOpenBot`` has already recorded
    such an upload when the request fails.
    """

    def __init__(self, handler):
        self.handler = handler

    async def handle_async_request(self, request):
        response = await self.handler(request)
        declared = request.headers.get("content-length")
        try:
            body = request.content
        except httpx.RequestNotRead:
            return response
        if request.method == "POST" and declared is not None and int(declared) != len(body):
            raise httpx.WriteError(f"body is {len(body)} bytes, Content-Length says {declared}")
        return response


def connection(handler):
    return OpenBotConnection(url="https://openbot.test", token=TOKEN, transport=StrictTransport(handler))


@pytest.fixture
def workdir(tmp_path):
    root = tmp_path / "work"
    root.mkdir()
    return root


async def refusal_of(sender, tool_use_id):
    return await sender.refusal(tool_use_id, 1)


# ── a fake Claude CLI that honours the adapter's PreToolUse hooks ──

async def run_pre_tool_use_hooks(options, tool_use_id, tool_input):
    """What the CLI does before a tool runs: every hook, each under its matcher's timeout."""
    decisions = []
    for matcher in (options.hooks or {}).get("PreToolUse", []):
        if matcher.matcher not in (None, "", SEND):
            continue
        for hook in matcher.hooks:
            output = await asyncio.wait_for(
                hook({"hook_event_name": "PreToolUse", "tool_name": SEND, "tool_use_id": tool_use_id,
                      "tool_input": tool_input, "session_id": "native"}, tool_use_id, {}),
                matcher.timeout or 60,
            )
            decisions.append((output or {}).get("hookSpecificOutput", {}))
    deny = next((d for d in decisions if d.get("permissionDecision") == "deny"), None)
    if deny:
        return "deny", deny.get("permissionDecisionReason")
    if any(d.get("permissionDecision") == "defer" for d in decisions):
        return "defer", None
    return "allow", None


def fake_cli(calls, seen):
    """A SessionWorker whose CLI makes the given send_file calls, one per turn.

    ``calls`` is a list of ``(tool_use_id, input, streamed)``, or of seconds to
    wait before the next call. A denied call is
    answered with an error tool result, as the CLI does; a deferred one ends
    the run with ``tool_deferred``.
    """

    class Worker:
        def __init__(self, thread, options):
            self.options = options
            seen["options"] = options

        async def start(self): pass
        async def stop(self, timeout=None): pass
        async def interrupt(self): seen["interrupted"] = True
        def is_alive(self): return True
        async def abandon_inflight(self, timeout): return True

        async def query(self, prompt, session_id):
            yield SystemMessage(subtype="init", data={"session_id": "native"})
            for index, call in enumerate(calls):
                if isinstance(call, (int, float)):
                    await asyncio.sleep(call)  # the model thinking before its next call
                    continue
                tool_use_id, tool_input, streamed = call
                raw = json.dumps(tool_input)
                block = ToolUseBlock(id=tool_use_id, name=SEND, input=tool_input)
                if streamed:
                    yield stream_event({"type": "message_start", "message": {"id": f"m{index}"}})
                    yield stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": tool_use_id, "name": SEND}})
                    yield stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": raw[:7]}})
                    yield stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": raw[7:]}})
                    # The CLI asks the hooks while the adapter is still consuming the stream.
                    hooks = asyncio.ensure_future(run_pre_tool_use_hooks(self.options, tool_use_id, tool_input))
                    # The order the real CLI (2.1.350) sends: the whole message
                    # before the block's content_block_stop.
                    yield AssistantMessage(content=[block], model="claude")
                    yield stream_event({"type": "content_block_stop"})
                    yield stream_event({"type": "message_delta", "delta": {"stop_reason": "tool_use"}})
                    yield stream_event({"type": "message_stop"})
                else:
                    hooks = asyncio.ensure_future(run_pre_tool_use_hooks(self.options, tool_use_id, tool_input))
                    yield AssistantMessage(content=[block], model="claude")
                decision, reason = await hooks
                seen.setdefault("decisions", []).append((decision, reason))
                if decision == "deny":
                    yield UserMessage(content=[ToolResultBlock(tool_use_id=tool_use_id, content=reason, is_error=True)])
                elif decision == "defer":
                    yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                                        session_id="native", stop_reason="tool_deferred",
                                        deferred_tool_use={"id": tool_use_id, "name": SEND, "input": tool_input})
                    return
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="native")

    return Worker


def asking_hooks(sender, stream):
    """A message stream as the CLI sends it: once a send_file call's whole message
    is sent, the run's PreToolUse hook is asked about it (``sender.answer_hook``,
    as the adapter's hook does), and its answer is awaited before the CLI goes on
    from the call (a tool result, the end of the turn, or the end of the stream)."""
    async def stream_with_hooks():
        asked = []
        streaming = {}  # parent_tool_use_id -> [tool_use_id, arguments so far] of a send_file call streaming

        def ask(tool_use_id, tool_input):
            asked.append(asyncio.ensure_future(sender.answer_hook(tool_use_id, tool_input)))

        async for message in stream:
            if isinstance(message, ResultMessage) or (isinstance(message, UserMessage) and any(
                    isinstance(block, ToolResultBlock) for block in message.content)):
                await asyncio.gather(*asked)
            if isinstance(message, AssistantMessage):
                for block in message.content:
                    if isinstance(block, ToolUseBlock) and block.name == SEND:
                        ask(block.id, block.input)
            elif isinstance(message, StreamEvent):
                # A call streamed without its whole message (as some tests do) is whole at its block's stop.
                event, parent = message.event, message.parent_tool_use_id
                block = event.get("content_block") or {}
                if event.get("type") == "content_block_start":
                    streaming.pop(parent, None)
                    if block.get("type") == "tool_use" and block.get("name") == SEND:
                        streaming[parent] = [block["id"], ""]
                elif event.get("type") == "content_block_delta" and parent in streaming:
                    streaming[parent][1] += (event.get("delta") or {}).get("partial_json", "")
                elif event.get("type") == "content_block_stop" and parent in streaming:
                    tool_use_id, raw = streaming.pop(parent)
                    with contextlib.suppress(ValueError):
                        ask(tool_use_id, json.loads(raw or "{}"))
            yield message
        await asyncio.gather(*asked)

    return stream_with_hooks()


async def run_adapter(monkeypatch, make_input, workdir, calls, *, fake=None, tools=(SEND_FILE_UPLOADS,), configured=True,
                      forwarded_props=None, options=None, **adapter_kwargs):
    seen = {}
    monkeypatch.setattr(adapter_module, "SessionWorker", fake_cli(calls, seen))
    openbot = {"openbot_url": "https://openbot.test", "openbot_agent_token": TOKEN} if configured else {}
    adapter = ClaudeAgentAdapter("t", options={"cwd": str(workdir), **(options or {})}, **openbot, **adapter_kwargs)
    if configured:
        assert adapter._openbot is not None
        adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake or FakeOpenBot()))
    seen["servers"] = capture_servers(adapter)
    props = {"openbotRun": RUN} if forwarded_props is None else forwarded_props
    inp = make_input(messages=[{"id": "u", "role": "user", "content": "Send the report"}], tools=list(tools), forwarded_props=props)
    try:
        events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()
    return events, seen


def capture_servers(adapter):
    """The MCP servers of each run's options as built, before the run swaps in its loopback endpoint."""
    built = []
    build = adapter.build_options

    def recording(*args, **kwargs):
        options = build(*args, **kwargs)
        built.append(dict(options.mcp_servers or {}))
        return options

    adapter.build_options = recording
    return built


def tool_events(events, tool_call_id):
    return [e for e in events if getattr(e, "tool_call_id", None) == tool_call_id]


def streamed_args(events):
    return json.loads("".join(e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS))


def snapshot_calls(events):
    snapshots = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT]
    messages = snapshots[-1].messages if snapshots else []
    calls = [call for m in messages for call in (getattr(m, "tool_calls", None) or [])]
    results = [m for m in messages if getattr(m, "role", None) == "tool"]
    return calls, results


def assistant_content_blocks(events):
    return [block for e in events if e.type == EventType.CUSTOM and e.name == "claude:assistant_content"
            for block in e.value["content"]]


def file_hook_matcher(options):
    """The PreToolUse matcher holding the adapter's own hook (it carries the send_file timeout)."""
    [matcher] = [m for m in options.hooks["PreToolUse"]
                 if any(getattr(h, "__name__", "") == "durable_hook" for h in m.hooks)]
    return matcher


# ── the contract fixture ──

def test_the_contract_fixture_describes_what_the_adapter_sends_and_reads():
    assert HEADERS == {"agentToken": openbot_files.TOKEN_HEADER, "run": openbot_files.RUN_HEADER,
                       "fileName": openbot_files.FILE_NAME_HEADER}
    assert CONTRACT["upload"]["path"] == openbot_files.FILES_PATH
    assert CONTRACT["download"]["path"] == openbot_files.FILES_PATH + "/{attachmentId}"
    assert CONTRACT["runAssertionProp"] == openbot_files.RUN_ASSERTION_PROP
    assert CONTRACT["baseUrl"]["toolCallPath"] == openbot_files.TOOL_CALL_PATH
    assert CONTRACT["upload"]["maxNameBytes"] == MAX_NAME_BYTES
    # OpenBot's own send_file arguments for an upload validate against its own schema.
    jsonschema.validate(CONTRACT["send"]["arguments"], UPLOADS_SCHEMA)
    # Every refusal is a problem whose detail the adapter shows.
    for problem in [*CONTRACT["upload"]["refusals"], *CONTRACT["download"]["refusals"],
                    CONTRACT["upload"]["tooLargeForAny"]["problem"]]:
        assert {"type", "title", "status", "detail", "code", "category", "retryable", "requestId", "traceId"} <= set(problem)
        assert problem["category"] in CONTRACT["problemCategories"]


def test_only_the_uploads_send_file_offers_a_file_id():
    assert offers_file_id(SEND_FILE_UPLOADS) is True
    assert offers_file_id(SEND_FILE_CONTENTS) is False


# ── send_file by path, through the adapter ──

@pytest.mark.parametrize("streamed", [True, False])
async def test_run_uploads_then_defers_with_the_file_id(monkeypatch, make_input, workdir, streamed):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    model_args = {"name": "report.md", "path": "report.md"}

    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", model_args, streamed)], fake=fake)

    assert seen["decisions"] == [("defer", None)]
    headers, body = fake.uploads[0]
    assert body == b"# Report"
    assert headers[HEADERS["run"]] == RUN and headers[HEADERS["agentToken"]] == TOKEN
    types = [e.type for e in tool_events(events, "tc1")]
    assert types == [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]
    forwarded = streamed_args(events)
    assert forwarded == {"fileId": file_id(1)}
    jsonschema.validate(forwarded, UPLOADS_SCHEMA)
    calls, _ = snapshot_calls(events)
    assert [json.loads(c.function.arguments) for c in calls] == [forwarded]
    # The client's raw view of the assistant message shows the forwarded call, never the path.
    [block] = [b for b in assistant_content_blocks(events) if b["type"] == "tool_use"]
    assert block["input"] == forwarded
    assert "report.md\"" not in json.dumps(block)
    # The model's own call is untouched.
    assert model_args == {"name": "report.md", "path": "report.md"}
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED


@pytest.mark.parametrize("streamed", [True, False])
async def test_refused_call_never_reaches_the_client(monkeypatch, make_input, workdir, streamed):
    (workdir.parent / "outside.md").write_text("not yours")
    fake = FakeOpenBot()

    events, seen = await run_adapter(
        monkeypatch, make_input, workdir, [("tc1", {"name": "report.md", "path": "../outside.md"}, streamed)], fake=fake)

    [(decision, reason)] = seen["decisions"]
    assert decision == "deny" and "outside the working directory" in reason
    assert fake.uploads == []
    assert tool_events(events, "tc1") == []
    assert [b for b in assistant_content_blocks(events) if b["type"] == "tool_use"] == []
    # A message that held only the refused call is not shown at all, not shown empty.
    assert [e for e in events if getattr(e, "name", None) == "claude:assistant_content"] == []
    calls, results = snapshot_calls(events)
    assert calls == [] and results == []
    assert "outside.md" not in json.dumps([e.model_dump() for e in events], default=str)
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED


@pytest.mark.parametrize("args", [
    {"name": "notes.md", "content": "# Notes"},
    {"fileId": file_id(7)},
    {"name": "x.md", "fileId": file_id(7), "content": None},
])
async def test_calls_without_a_path_reach_openbot_as_the_model_made_them(monkeypatch, make_input, workdir, args):
    fake = FakeOpenBot()
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", args, True)], fake=fake)
    assert seen["decisions"] == [("defer", None)]
    assert fake.uploads == []
    assert streamed_args(events) == args


async def test_upload_outlasting_the_wait_is_refused_cancelled_and_never_forwarded(monkeypatch, make_input, workdir):
    (workdir / "big.bin").write_bytes(b"x" * 10)
    fake = FakeOpenBot(hang=True)
    monkeypatch.setattr(ClaudeAgentAdapter, "_send_file_wait_seconds", lambda self: 0.05)

    events, seen = await run_adapter(
        monkeypatch, make_input, workdir, [("tc1", {"name": "big.bin", "path": "big.bin"}, True)], fake=fake)

    [(decision, reason)] = seen["decisions"]
    assert decision == "deny" and "not ready to send within 0.05 seconds" in reason
    assert fake.cancelled
    assert tool_events(events, "tc1") == []
    assert file_id(1) not in json.dumps([e.model_dump() for e in events], default=str)
    assert snapshot_calls(events) == ([], [])


async def test_an_upload_still_running_at_the_query_deadline_is_refused_and_cancelled_then(
        monkeypatch, make_input, workdir):
    # The hook's own wait (capped at the query timeout, 1 s) starts with the
    # call, 0.2 s after the query's clock, so it would end at 1.2 s at the
    # earliest: the query deadline at 1 s itself must stop the upload.
    (workdir / "big.bin").write_bytes(b"x" * 10)
    fake = FakeOpenBot(hang=True)
    reasons = []
    close = FileSender.close

    def recording_close(self, reason):
        reasons.append(reason)
        close(self, reason)

    monkeypatch.setattr(FileSender, "close", recording_close)

    # wait_for only keeps a regression from hanging the suite; nothing is timed.
    events, _ = await asyncio.wait_for(run_adapter(
        monkeypatch, make_input, workdir, [0.2, ("tc1", {"name": "big.bin", "path": "big.bin"}, True)], fake=fake,
        query_timeout_seconds=1), 30)

    assert reasons and "1-second limit" in reasons[0]
    assert fake.cancelled
    assert [e.type for e in events][-1] == EventType.RUN_ERROR
    assert tool_events(events, "tc1") == []
    assert file_id(1) not in json.dumps([e.model_dump() for e in events], default=str)


async def test_a_cancelled_send_releases_the_waiting_hook_at_once(workdir):
    (workdir / "big.bin").write_bytes(b"x" * 10)
    fake = FakeOpenBot(hang=True)
    sender = FileSender(workdir, connection(fake), RUN)
    preparing = asyncio.ensure_future(sender.prepare("tc1", {"path": "big.bin"}))
    await asyncio.sleep(0.05)
    preparing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await preparing
    # The CLI's hook is not left waiting out the whole upload wait.
    reason = str(await asyncio.wait_for(sender.refusal("tc1"), 1))
    assert "run ended before the file was sent" in reason and "Nothing was sent" in reason
    assert fake.cancelled


async def test_after_the_run_ends_every_undecided_send_is_refused(workdir):
    (workdir / "big.bin").write_bytes(b"x" * 10)
    fake = FakeOpenBot(hang=True)
    sender = FileSender(workdir, connection(fake), RUN)
    preparing = asyncio.ensure_future(sender.prepare("tc1", {"path": "big.bin"}))
    waiting = asyncio.ensure_future(sender.refusal("tc1"))
    await asyncio.sleep(0.05)

    sender.close("The run ended before the file was sent. Nothing was sent.")

    assert await asyncio.wait_for(preparing, 1) is None
    assert "run ended" in str(await asyncio.wait_for(waiting, 1))
    assert fake.cancelled
    # A call the stream never got to is refused at once too.
    assert "run ended" in str(await asyncio.wait_for(sender.refusal("tc2"), 1))


async def test_a_send_the_run_never_decided_is_refused_when_the_run_ends(monkeypatch, make_input, workdir):
    # The stream ends with a send_file cut off mid-arguments, while the CLI
    # still asks its hook about it: the hook is answered when the run ends,
    # not after the whole upload wait.
    seen = {}

    class Worker:
        def __init__(self, thread, options):
            seen["options"] = options

        async def start(self): pass
        async def stop(self, timeout=None): pass
        def is_alive(self): return True

        async def query(self, prompt, session_id):
            yield SystemMessage(subtype="init", data={"session_id": "native"})
            yield stream_event({"type": "message_start", "message": {"id": "m0"}})
            yield stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": "tc1", "name": SEND}})
            yield stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": '{"pa'}})
            seen["hook"] = asyncio.ensure_future(run_pre_tool_use_hooks(seen["options"], "tc1", {"path": "a.txt"}))
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                                session_id="native")

    monkeypatch.setattr(adapter_module, "SessionWorker", Worker)
    adapter = ClaudeAgentAdapter("t", options={"cwd": str(workdir)}, openbot_url="https://openbot.test",
                                 openbot_agent_token=TOKEN)
    inp = make_input(messages=[{"id": "u", "role": "user", "content": "Send it"}], tools=[SEND_FILE_UPLOADS],
                     forwarded_props={"openbotRun": RUN})
    try:
        events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()
    assert tool_events(events, "tc1") == []
    decision, reason = await asyncio.wait_for(seen["hook"], 1)
    assert decision == "deny" and "run ended" in reason


@pytest.mark.parametrize("query_timeout, wait", [(None, SEND_FILE_WAIT_SECONDS), (0, SEND_FILE_WAIT_SECONDS),
                                                 (90.5, 90.5), (7200, SEND_FILE_WAIT_SECONDS)])
async def test_the_upload_wait_is_bounded_by_the_query_timeout(monkeypatch, make_input, workdir, query_timeout, wait):
    (workdir / "a.txt").write_text("hi")
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "a.txt"}, True)],
                                     query_timeout_seconds=query_timeout)
    assert seen["decisions"] == [("defer", None)]
    # The CLI's own hook timeout outlasts the adapter's wait, so the CLI
    # never drops the adapter's answer.
    assert file_hook_matcher(seen["options"]).timeout == int(-(-wait // 1)) + SEND_FILE_HOOK_MARGIN_SECONDS


async def test_without_a_file_upload_there_is_no_hook_timeout(monkeypatch, make_input, workdir):
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [], tools=(SEND_FILE_CONTENTS,))
    assert file_hook_matcher(seen["options"]).timeout is None


async def test_run_with_spec_valid_but_unusual_send_file_parameters_finishes(monkeypatch, make_input, workdir):
    odd = {"name": "send_file", "description": "d", "parameters": "a string schema"}
    events, _ = await run_adapter(monkeypatch, make_input, workdir, [], tools=(odd,))
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED


@pytest.mark.parametrize("props, logged", [
    ({}, "carries no forwardedProps.openbotRun"),
    ({"openbotRun": "two words"}, "forwardedProps.openbotRun contains a space"),
])
async def test_a_run_without_a_usable_run_assertion_is_logged_once_and_offered_contents_only(
        monkeypatch, make_input, workdir, caplog, props, logged):
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.adapter"):
        events, seen = await run_adapter(monkeypatch, make_input, workdir, [], forwarded_props=props)
    assert caplog.text.count(logged) == 1
    tools = await _tools_of(seen["servers"][-1])
    assert "path" not in tools["send_file"].inputSchema["properties"]
    assert "openbot_download_attachment" not in tools


async def test_no_file_sender_when_path_could_not_be_added(monkeypatch, make_input, workdir):
    def broken(tool_def):
        raise RuntimeError("cannot add path")

    monkeypatch.setattr(adapter_module, "send_file_tool_def", broken)
    args = {"name": "notes.md", "content": "# Notes"}
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", args, True)])
    tools = await _tools_of(seen["servers"][-1])
    assert "path" not in tools["send_file"].inputSchema["properties"]
    # send_file is then an ordinary frontend tool: not held back, no long hook wait.
    assert file_hook_matcher(seen["options"]).timeout is None
    assert streamed_args(events) == args


async def test_openbot_with_non_object_forwarded_props_finishes_offering_contents_only(
        monkeypatch, make_input, workdir, caplog):
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.adapter"):
        events, seen = await run_adapter(monkeypatch, make_input, workdir, [], forwarded_props=["openbotRun"])
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED
    assert "carries no forwardedProps.openbotRun" in caplog.text
    assert "openbot_download_attachment" not in await _tools_of(seen["servers"][-1])


async def test_hook_denies_a_refused_call_and_skips_a_replay(workdir):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    await sender.prepare("tc1", {"path": "../nope"})
    await sender.prepare("tc2", {"name": "x", "content": "text"})
    hook = {"hook_event_name": "PreToolUse", "tool_name": SEND}
    refusal = ClaudeAgentAdapter._send_file_refusal

    denied = await refusal(sender, None, {**hook, "tool_use_id": "tc1"})
    assert denied["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert "Nothing was sent" in denied["hookSpecificOutput"]["permissionDecisionReason"]
    assert await refusal(sender, None, {**hook, "tool_use_id": "tc2"}) is None

    class Binding:
        pending = {"id": "tc1"}

    class Recovery:
        binding = Binding()

    # The deferred call replayed on resume is never refused again.
    assert await refusal(sender, Recovery(), {**hook, "tool_use_id": "tc1"}) is None
    # Other tools, and runs without a file sender, pass straight through.
    assert await refusal(sender, None, {**hook, "tool_name": "Bash", "tool_use_id": "tc1"}) is None
    assert await refusal(None, None, {**hook, "tool_use_id": "tc1"}) is None


async def test_held_call_cut_off_mid_arguments_gets_no_end_without_a_start(workdir, make_input):
    adapter = ClaudeAgentAdapter("t")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    stream = aiter([
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": "tc1", "name": SEND}}),
        stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": '{"pa'}}),
    ])
    events = [e async for e in adapter._stream_claude_sdk(asking_hooks(sender, stream), "th", "r", make_input(), {"send_file"}, file_sender=sender)]
    assert tool_events(events, "tc1") == []


async def test_unreadable_arguments_are_refused_saying_so(workdir):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", UNREADABLE_ARGUMENTS) is None
    assert "not valid JSON" in await refusal_of(sender, "tc1")


# ── FileSender ──

async def test_path_is_uploaded_and_forwarded_as_file_id_alone(workdir):
    (workdir / "report.pdf").write_bytes(b"%PDF-1.7 binary \x00\xff")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)

    forwarded = await sender.prepare("tc1", {"name": "Q3 r\u00e9port.pdf", "path": "report.pdf"})

    assert forwarded == {"fileId": file_id(1)}
    jsonschema.validate(forwarded, UPLOADS_SCHEMA)
    headers, body = fake.uploads[0]
    assert body == b"%PDF-1.7 binary \x00\xff"
    assert headers["content-length"] == str(len(body))
    assert headers[HEADERS["agentToken"]] == TOKEN
    assert headers[HEADERS["run"]] == RUN
    assert headers[HEADERS["fileName"]] == "Q3%20r%C3%A9port.pdf"
    assert headers["content-type"] == CONTRACT["upload"]["contentTypeClaimsNothing"]  # never a guess
    assert "idempotency-key" not in headers
    assert fake.requests == [("POST", FILES.encode())]
    assert await refusal_of(sender, "tc1") is None
    # Asked again, it answers the forwarded arguments, never the model's path.
    assert await sender.prepare("tc1", {"name": "x", "path": "report.pdf"}) == forwarded


@pytest.mark.parametrize("given, path, sent", [
    ("a/b.pdf", "data.bin", "b.pdf"),
    ("back\\slash.txt", "data.bin", "slash.txt"),
    ("a\nb\u2028c\x85.txt", "data.bin", "abc.txt"),
    ("  report.pdf  ", "data.bin", "report.pdf"),
    ("  ", "data.bin", "data.bin"),
    (None, "data.bin", "data.bin"),
])
async def test_the_name_is_sent_as_openbot_keeps_it(workdir, given, path, sent):
    (workdir / "data.bin").write_bytes(b"x")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"name": given, "path": path})
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == sent


def test_a_long_name_is_cut_before_its_extension():
    long = upload_name("n" * 600 + ".txt", "x")
    assert long.endswith(".txt") and len(long.encode()) == MAX_NAME_BYTES
    wide = upload_name("\u00e9" * 200 + ".md", "x")
    assert wide.endswith(".md") and len(wide.encode()) <= MAX_NAME_BYTES
    assert wide[:-3] == "\u00e9" * len(wide[:-3])  # never cut inside a character
    assert upload_name("x" * 255, "y") == "x" * 255


async def test_unknown_extension_claims_nothing(workdir):
    (workdir / "data.qqq").write_bytes(b"x")
    fake = FakeOpenBot()
    await FileSender(workdir, connection(fake), RUN).prepare("tc1", {"path": "data.qqq"})
    assert fake.uploads[0][0]["content-type"] == CONTRACT["upload"]["contentTypeClaimsNothing"]


@pytest.mark.parametrize("status", [200, 201, 299])
async def test_any_2xx_with_a_file_id_is_success(workdir, status):
    (workdir / "a.txt").write_text("hi")
    sender = FileSender(workdir, connection(FakeOpenBot(upload_status=status)), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) == {"fileId": file_id(1)}


@pytest.mark.parametrize("problem", CONTRACT["upload"]["refusals"], ids=lambda p: str(p["status"]))
async def test_a_refused_upload_shows_the_problem_detail_only(workdir, problem):
    (workdir / "a.txt").write_text("hi")
    sender = FileSender(workdir, connection(FakeOpenBot(refuse=problem)), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    expected = f"OpenBot answered {problem['status']}: {problem['detail']}"
    if problem["retryable"]:
        expected += " It may work if you try again."
    if "Nothing was" not in problem["detail"]:
        expected += " Nothing was sent."
    assert reason == expected
    assert problem["requestId"] not in reason and "{" not in reason


async def test_a_file_larger_than_any_openbot_takes_shows_the_detail_once_its_body_was_read(workdir):
    (workdir / "big.bin").write_bytes(b"x" * 10)
    fake = FakeOpenBot(largest_file=5)
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    problem = CONTRACT["upload"]["tooLargeForAny"]["problem"]
    assert await refusal_of(sender, "tc1") == f"OpenBot answered 413: {problem['detail']}"
    assert fake.drained == [10]  # OpenBot read the whole body before it answered
    assert fake.uploads == []


@pytest.mark.parametrize("error, says", [
    (httpx.ConnectError("connection refused"), "could not be reached (connection refused)"),
    (httpx.ReadTimeout("timed out"), "did not answer in time (timed out)"),
])
async def test_an_unreachable_or_silent_openbot_is_named(workdir, error, says):
    (workdir / "a.txt").write_text("hi")

    async def down(request):
        raise error

    sender = FileSender(workdir, connection(down), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert says in reason and "largest file" not in reason


@pytest.mark.parametrize("status, body, says", [
    (302, {"fileId": "f"}, "OpenBot answered 302"),
    (502, None, "OpenBot answered 502: <html>bad gateway</html>"),
    (201, {"name": "a.txt"}, "without a fileId"),
    (201, {"fileId": 7}, "without a fileId"),
    (201, {"fileId": ""}, "without a fileId"),
    (201, ["f"], "without a fileId"),
])
async def test_other_upload_failures_are_refusals(workdir, status, body, says):
    (workdir / "a.txt").write_text("hi")

    async def answer(request):
        await request.aread()
        if body is None:
            return httpx.Response(status, text="<html>bad gateway</html>")
        return httpx.Response(status, json=body)

    sender = FileSender(workdir, connection(answer), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert says in reason and reason.endswith("Nothing was sent.")


async def test_upload_sends_the_opened_length_even_if_the_file_grows(workdir):
    target = workdir / "log.txt"
    target.write_bytes(b"0123456789")
    fake = FakeOpenBot(before_read=lambda: target.write_bytes(b"0123456789 and more written later"))
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "log.txt"}) == {"fileId": file_id(1)}
    headers, body = fake.uploads[0]
    assert headers["content-length"] == "10"
    assert body == b"0123456789"


async def test_upload_of_a_file_that_shrinks_is_refused(workdir):
    target = workdir / "log.txt"
    target.write_bytes(b"0123456789")
    fake = FakeOpenBot(before_read=lambda: target.write_bytes(b"01"))
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "log.txt"}) is None
    assert "got shorter while it was being sent" in await refusal_of(sender, "tc1")


async def test_an_empty_file_is_refused_without_an_upload(workdir):
    (workdir / "empty.txt").write_bytes(b"")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "empty.txt"}) is None
    assert await refusal_of(sender, "tc1") == "empty.txt is empty. Nothing was sent."
    assert fake.requests == []


async def test_absolute_path_inside_workdir_is_sent(workdir):
    (workdir / "out").mkdir()
    (workdir / "out" / "a.txt").write_text("hello")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": str(workdir / "out" / "a.txt")}) == {"fileId": file_id(1)}


@pytest.mark.skipif(sys.platform != "darwin", reason="a case-insensitive macOS volume")
async def test_a_working_directory_spelled_in_another_case_still_sends(tmp_path):
    (tmp_path / "CaseDir").mkdir()
    (tmp_path / "CaseDir" / "a.txt").write_text("hi")
    if not (tmp_path / "casedir").exists():
        pytest.skip("the volume is case-sensitive")
    sender = FileSender(tmp_path / "casedir", connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) == {"fileId": file_id(1)}


@pytest.mark.parametrize("args", [
    {"name": "a.txt", "path": "a.txt", "content": ""},
    {"name": "a.txt", "path": "a.txt", "content": None, "fileId": None, "encoding": "base64"},
])
async def test_empty_or_null_other_fields_count_as_absent(workdir, args):
    (workdir / "a.txt").write_text("hi")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", args) == {"fileId": file_id(1)}


async def test_content_without_path_is_forwarded_untouched(workdir):
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    args = {"name": "notes.md", "content": "# Notes"}
    assert await sender.prepare("tc1", args) is args
    assert await sender.prepare("tc2", {**args, "path": ""}) == args
    assert fake.uploads == []
    assert sender.forwarded("tc1") is args
    assert await refusal_of(sender, "tc1") is None


@pytest.mark.parametrize("args, says", [
    ({"name": "a.txt", "path": "a.txt", "content": "hi"}, "`path` or `content`, not both"),
    ({"name": "a.txt", "path": "a.txt", "fileId": file_id(3)}, "`path` or `fileId`, not both"),
    ({"name": "a.txt", "path": 5}, "must be a string"),
    (None, "must be an object"),
    ("a.txt", "must be an object"),
])
async def test_malformed_calls_are_refused(workdir, args, says):
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", args) is None
    reason = await refusal_of(sender, "tc1")
    assert says in reason and "Nothing was sent" in reason
    assert fake.uploads == []


@pytest.mark.parametrize("given", ["../secret.txt", "SYMLINK", "ABSOLUTE"])
async def test_paths_outside_workdir_are_refused_before_opening(workdir, given):
    secret = workdir.parent / "secret.txt"
    secret.write_text("not yours")
    if given == "SYMLINK":
        if sys.platform == "win32":
            pytest.skip("symlinks need privileges on Windows")
        (workdir / "link.txt").symlink_to(secret)
    given = {"SYMLINK": "link.txt", "ABSOLUTE": str(secret)}.get(given, given)
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)

    assert await sender.prepare("tc1", {"path": given}) is None
    reason = await refusal_of(sender, "tc1")
    assert "is outside the working directory" in reason and "once opened" not in reason
    assert fake.uploads == []


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
async def test_file_swapped_for_a_symlink_after_the_check_is_refused(monkeypatch, workdir):
    secret = workdir.parent / "secret.txt"
    secret.write_text("not yours")
    target = workdir / "a.txt"
    target.write_text("mine")
    checked = openbot_files.resolve_inside

    def swap_after_check(cwd, given):
        resolved = checked(cwd, given)
        target.unlink()
        target.symlink_to(secret)
        return resolved

    monkeypatch.setattr(openbot_files, "resolve_inside", swap_after_check)
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "symbolic link" in reason and "Nothing was sent" in reason
    assert fake.uploads == []


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
async def test_directory_swapped_for_a_symlink_after_the_check_is_refused(monkeypatch, workdir):
    outside = workdir.parent / "outside"
    outside.mkdir()
    (outside / "a.txt").write_text("not yours")
    (workdir / "sub").mkdir()
    (workdir / "sub" / "a.txt").write_text("mine")
    checked = openbot_files.resolve_inside

    def swap_after_check(cwd, given):
        resolved = checked(cwd, given)
        os.rename(workdir / "sub", workdir / "was-sub")
        (workdir / "sub").symlink_to(outside, target_is_directory=True)
        return resolved

    monkeypatch.setattr(openbot_files, "resolve_inside", swap_after_check)
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "sub/a.txt"}) is None
    assert "turned out to be outside the working directory" in await refusal_of(sender, "tc1")
    assert fake.uploads == []


@pytest.mark.parametrize("given", ["build", "."])
async def test_directory_is_refused(workdir, given):
    (workdir / "build").mkdir()
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": given}) is None
    assert "is a directory" in await refusal_of(sender, "tc1")


async def test_missing_file_is_refused(workdir):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "nope.txt"}) is None
    assert "There is no file" in await refusal_of(sender, "tc1")


async def test_refusal_on_timeout_is_final(workdir):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    first = await sender.refusal("tc1", 0.01)
    assert first and "Nothing was sent" in first
    # Once refused, the call stays refused, and is never prepared afterwards.
    assert await sender.refusal("tc1", 0.01) == first
    (workdir / "a.txt").write_text("hi")
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None


async def test_refusal_made_while_the_upload_finishes_still_stands(monkeypatch, workdir, caplog):
    (workdir / "a.txt").write_text("hi")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)

    async def upload_refused_meanwhile(*args, **kwargs):
        sender._settle("tc1", "The file was not ready to send in time. Nothing was sent.")
        return "file-late"

    monkeypatch.setattr(sender, "_upload", upload_refused_meanwhile)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    # The upload OpenBot now keeps unsent is named in the log.
    assert "file-late" in caplog.text
    assert sender.forwarded("tc1") is None
    assert "not ready" in await refusal_of(sender, "tc1")


async def test_unexpected_error_is_refused_and_logged_with_traceback(monkeypatch, workdir, caplog):
    (workdir / "a.txt").write_text("hi")

    async def broken(*args, **kwargs):
        raise KeyError("bug")

    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    monkeypatch.setattr(sender, "_upload", broken)
    with caplog.at_level(logging.ERROR, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    assert "could not be sent" in await refusal_of(sender, "tc1")
    assert any(record.exc_info for record in caplog.records)


async def test_a_file_opened_after_its_call_was_cancelled_is_closed(monkeypatch, workdir):
    (workdir / "a.txt").write_text("hi")
    gate = threading.Event()
    opened = {}
    real_open = openbot_files._open_inside

    def slow_open(cwd, given):
        gate.wait(5)
        opened["fd"], size = real_open(cwd, given)
        opened["closes_before"] = len(closed)  # an earlier close may have freed the same number
        return opened["fd"], size

    closed = []
    real_close = os.close
    monkeypatch.setattr(os, "close", lambda fd: (closed.append(fd), real_close(fd))[1])
    monkeypatch.setattr(openbot_files, "_open_inside", slow_open)
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    preparing = asyncio.ensure_future(sender.prepare("tc1", {"path": "a.txt"}))
    await asyncio.sleep(0.05)
    preparing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await preparing
    gate.set()
    def closed_since_opened():
        return "fd" in opened and opened["fd"] in closed[opened["closes_before"]:]

    for _ in range(200):
        if closed_since_opened():
            break
        await asyncio.sleep(0.01)
    assert closed_since_opened()


async def test_a_descriptor_is_closed_only_after_its_thread_is_done_with_it(monkeypatch, tmp_path):
    path = tmp_path / "a.bin"
    path.write_bytes(b"abc")
    gate = threading.Event()
    real_read = os.read

    def slow_read(fd, size):
        gate.wait(5)
        return real_read(fd, size)

    closed = []
    real_close = os.close
    monkeypatch.setattr(os, "close", lambda fd: (closed.append(fd), real_close(fd))[1])
    monkeypatch.setattr(os, "read", slow_read)
    opened = _ThreadFd(os.open(path, os.O_RDONLY))
    reading = asyncio.ensure_future(opened.read(3))
    await asyncio.sleep(0.05)
    reading.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reading
    before = len(closed)
    opened.close()
    assert opened.fd not in closed[before:]  # the thread is still reading it
    gate.set()
    for _ in range(200):
        if opened.fd in closed[before:]:
            break
        await asyncio.sleep(0.01)
    assert opened.fd in closed[before:]


async def test_a_deferred_close_that_fails_is_logged_not_left_to_the_loop(monkeypatch, tmp_path, caplog):
    path = tmp_path / "a.bin"
    path.write_bytes(b"abc")
    gate = threading.Event()

    def slow_failing_read(fd, size):
        gate.wait(5)
        raise OSError(5, "Input/output error")

    real_close = os.close
    opened = _ThreadFd(os.open(path, os.O_RDONLY))

    def failing_close(fd):
        if fd == opened.fd:
            real_close(fd)
            raise OSError(9, "Bad file descriptor")
        real_close(fd)

    loop_errors = []
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda _loop, context: loop_errors.append(context))
    monkeypatch.setattr(os, "read", slow_failing_read)
    monkeypatch.setattr(os, "close", failing_close)
    try:
        reading = asyncio.ensure_future(opened.read(3))
        await asyncio.sleep(0.05)
        reading.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reading
        with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
            opened.close()
            gate.set()
            for _ in range(200):
                if "Bad file descriptor" in caplog.text:
                    break
                await asyncio.sleep(0.01)
            del reading
            import gc
            gc.collect()
            await asyncio.sleep(0.01)
    finally:
        loop.set_exception_handler(None)
    assert "Bad file descriptor" in caplog.text
    assert loop_errors == []


async def test_a_late_open_whose_close_fails_is_logged_not_left_to_the_loop(monkeypatch, workdir, caplog):
    (workdir / "a.txt").write_text("hi")
    gate = threading.Event()
    real_open = openbot_files._open_inside
    late = {}

    def slow_open(cwd, given):
        gate.wait(5)
        late["fd"], size = real_open(cwd, given)
        return late["fd"], size

    real_close = os.close

    def failing_close(fd):
        real_close(fd)
        if fd == late.get("fd"):
            raise OSError(9, "Bad file descriptor")

    loop_errors = []
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda _loop, context: loop_errors.append(context))
    monkeypatch.setattr(os, "close", failing_close)
    monkeypatch.setattr(openbot_files, "_open_inside", slow_open)
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    try:
        with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
            preparing = asyncio.ensure_future(sender.prepare("tc1", {"path": "a.txt"}))
            await asyncio.sleep(0.05)
            preparing.cancel()
            with pytest.raises(asyncio.CancelledError):
                await preparing
            gate.set()
            for _ in range(200):
                if "Bad file descriptor" in caplog.text:
                    break
                await asyncio.sleep(0.01)
    finally:
        loop.set_exception_handler(None)
    assert "Bad file descriptor" in caplog.text
    assert loop_errors == []


async def test_a_local_refusal_is_logged(workdir, caplog):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    with caplog.at_level(logging.INFO, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"path": "../elsewhere.txt"}) is None
    assert "tc1" in caplog.text and "outside the working directory" in caplog.text


async def test_a_connection_that_ends_after_the_whole_file_was_sent_is_not_blamed_on_its_size(workdir):
    (workdir / "a.txt").write_bytes(b"x" * 10)

    async def reads_then_drops(request):
        await request.aread()
        raise httpx.RemoteProtocolError("")

    sender = FileSender(workdir, connection(reads_then_drops), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "largest file" not in reason and "after the whole file was sent" in reason
    assert "RemoteProtocolError" in reason and reason.endswith("Nothing was sent.")


async def test_a_file_linked_from_outside_the_working_directory_too_is_sent(monkeypatch, workdir):
    # On macOS F_GETPATH may name any hard link of a file; a file inside the
    # working directory that also has a link outside it is still inside.
    (workdir / "a.txt").write_text("hi")
    outside = workdir.parent / "elsewhere.txt"
    os.link(workdir / "a.txt", outside)
    real_path_of_fd = openbot_files._path_of_fd
    monkeypatch.setattr(openbot_files, "_path_of_fd",
                        lambda fd: outside if stat.S_ISREG(os.fstat(fd).st_mode) else real_path_of_fd(fd))
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) == {"fileId": file_id(1)}
    assert fake.uploads[0][1] == b"hi"


async def test_a_linked_file_whose_inside_name_is_another_file_is_refused(monkeypatch, workdir):
    (workdir / "a.txt").write_text("inside")
    (workdir.parent / "secret.txt").write_text("secret")
    os.link(workdir.parent / "secret.txt", workdir.parent / "secret-link.txt")
    real_open = os.open

    def open_the_outside_file(path, flags, *args, **kwargs):
        if str(path) == str(workdir.resolve() / "a.txt"):
            path = workdir.parent / "secret.txt"
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", open_the_outside_file)
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    assert "outside the working directory" in await refusal_of(sender, "tc1")
    assert fake.uploads == []


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs named pipes")
async def test_something_other_than_a_file_once_opened_is_refused(monkeypatch, workdir):
    # The real pre-check passes on a regular file; the file is then swapped
    # for a named pipe before it is opened (the race, made deterministic).
    (workdir / "pipe").write_text("hi")
    checked = openbot_files._readable_file

    def swapped_after_the_check(cwd, given):
        found = checked(cwd, given)
        (workdir / "pipe").unlink()
        os.mkfifo(workdir / "pipe")
        return found

    monkeypatch.setattr(openbot_files, "_readable_file", swapped_after_the_check)
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "pipe"}) is None
    assert "not a regular file" in await refusal_of(sender, "tc1")


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS volumes ignore letter case")
async def test_an_absolute_path_spelled_in_another_case_is_inside(workdir):
    (workdir / "a.txt").write_text("hi")
    other_case = str(workdir.resolve() / "a.txt").swapcase()
    if not os.path.exists(other_case):
        pytest.skip("this volume compares letter case")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": other_case}) == {"fileId": file_id(1)}


async def test_rewrite_message_drops_refused_calls_and_empty_messages(workdir):
    from ag_ui.core import AssistantMessage as AguiAssistantMessage, FunctionCall, ToolCall
    (workdir / "a.txt").write_text("hi")
    (workdir.parent / "outside.txt").write_text("not yours")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "../outside.txt"}) is None
    assert await sender.prepare("tc2", {"path": "a.txt"}) == {"fileId": file_id(1)}

    def message(*ids, content=None):
        return AguiAssistantMessage(id="m", role="assistant", content=content, tool_calls=[
            ToolCall(id=i, type="function", function=FunctionCall(name="send_file", arguments='{"path": "a"}')) for i in ids])

    assert sender.rewrite_message(message("tc1")) is None
    assert sender.rewrite_message(message("tc1", content="Here it is")).tool_calls is None
    [call] = sender.rewrite_message(message("tc1", "tc2")).tool_calls
    assert json.loads(call.function.arguments) == {"fileId": file_id(1)}
    untouched = message("tc3")
    assert sender.rewrite_message(untouched) is untouched


# ── the send_file definition offered to Claude ──

ODD_PARAMETERS = {
    "string": "a string schema",
    "list": ["x"],
    "true": True,
    "properties-list": {"type": "object", "properties": ["name", "fileId"]},
    "properties-string": {"type": "object", "properties": "name fileId"},
    "required-string": {"type": "object", "properties": {"name": {}, "fileId": {}}, "required": "name"},
    "required-path": {"type": "object", "properties": {"name": {}, "fileId": {}}, "required": ["path"]},
    "declares-path": {"type": "object", "properties": {"fileId": {}, "path": {"type": "integer"}}},
    "anyOf": {"type": "object", "properties": {"content": {"type": "string"}, "fileId": {"type": "string"}},
              "anyOf": [{"required": ["content"]}, {"required": ["fileId"]}]},
    "oneOf": {"type": "object", "properties": {"content": {"type": "string"}, "fileId": {"type": "string"}},
              "oneOf": [{"required": ["content"]}, {"required": ["fileId"]}]},
    "dependentRequired": {"type": "object", "properties": {"name": {"type": "string"}, "fileId": {"type": "string"}},
                          "dependentRequired": {"name": ["fileId"]}},
    "$ref": {"type": "object", "properties": {"fileId": {"type": "string"}}, "$ref": "#/$defs/x", "$defs": {"x": {}}},
    "propertyNames": {"type": "object", "properties": {"fileId": {"type": "string"}},
                      "propertyNames": {"enum": ["name", "content", "fileId"]}},
    "not-object": {"type": "array", "properties": {"fileId": {}}},
    "maxProperties": {"type": "object", "properties": {"name": {}, "fileId": {}}, "maxProperties": 1},
    # A schema that takes no fileId at all, or no string one, cannot carry the upload's id.
    "fileId-false": {"type": "object", "properties": {"name": {}, "content": {}, "fileId": False}},
    "fileId-integer": {"type": "object", "properties": {"name": {}, "fileId": {"type": "integer"}}},
    "fileId-not-schema": {"type": "object", "properties": {"name": {}, "fileId": "string"}},
}


@pytest.mark.parametrize("file_id_schema", [True, {}, {"type": "string"}, {"type": ["string", "null"]},
                                            {"type": "string", "format": "uuid"}])
def test_a_file_id_taking_a_string_is_offered_a_path(file_id_schema):
    assert offers_file_id({"name": "send_file", "parameters": {
        "type": "object", "properties": {"name": {}, "fileId": file_id_schema}}}) is True


@contextlib.asynccontextmanager
async def _mcp_client(server):
    """A client session on an in-process MCP server, connected as claude_agent_sdk connects it.

    Only MCP's public client API, so it works across the MCP versions the
    package allows (MCP 2 has no ``Server.request_handlers``).
    """
    import anyio
    from mcp import ClientSession
    from mcp.shared.memory import create_client_server_memory_streams
    async with create_client_server_memory_streams() as (client_streams, server_streams), \
            anyio.create_task_group() as tasks:
        tasks.start_soon(server.run, *server_streams, server.create_initialization_options())
        async with ClientSession(*client_streams) as client:
            await client.initialize()
            yield client
        tasks.cancel_scope.cancel()


def _wire_fields(model) -> types.SimpleNamespace:
    """An MCP result's fields under their wire names (``inputSchema``, ``isError``), which MCP 1 and 2
    share; MCP 2 names the attributes themselves in snake case."""
    return types.SimpleNamespace(**{key: getattr(model, attribute) for attribute, key in (
        (attribute, field.alias or attribute) for attribute, field in type(model).model_fields.items())})


async def _call_tool(server, name, arguments):
    """``server``'s answer to a call of tool ``name``: ``isError`` and ``content``, as MCP sends them."""
    async with _mcp_client(server) as client:
        return _wire_fields(await client.call_tool(name, arguments))


async def _tools_of(options):
    """The tools of the ``ag_ui`` MCP server in ``options`` (or in a dict of MCP servers), their fields
    under their wire names (``inputSchema``)."""
    servers = options if isinstance(options, dict) else options.mcp_servers
    async with _mcp_client(servers["ag_ui"]["instance"]) as client:
        result = await client.list_tools()
    return {tool.name: _wire_fields(tool) for tool in result.tools}


def openbot_adapter(**kwargs):
    return ClaudeAgentAdapter(name="t", openbot_url="https://openbot.test", openbot_agent_token=TOKEN, **kwargs)


def run_input(make_input, *tools, run=RUN):
    return make_input(tools=list(tools), forwarded_props={"openbotRun": run} if run else {})


@pytest.mark.parametrize("shape", list(ODD_PARAMETERS))
async def test_unusual_send_file_parameters_are_passed_through(make_input, shape):
    tool = {"name": "send_file", "description": "d", "parameters": ODD_PARAMETERS[shape]}
    adapter = openbot_adapter()
    inp = run_input(make_input, tool)
    assert offers_file_id(tool) is False
    options = adapter.build_options(inp)
    tools = await _tools_of(options)
    assert "send_file" in tools
    assert "Do not upload it yourself" not in tools["send_file"].description
    assert adapter._file_sender(inp, options) is None


async def test_the_uploads_send_file_is_offered_with_a_path(make_input):
    adapter = openbot_adapter()
    inp = run_input(make_input, SEND_FILE_UPLOADS)
    options = adapter.build_options(inp)
    send_file = (await _tools_of(options))["send_file"]
    schema = send_file.inputSchema
    assert set(schema["properties"]) == {"name", "content", "encoding", "fileId", "path"}
    assert schema["additionalProperties"] is False
    assert schema.get("required", []) == []
    assert send_file.description.startswith(SEND_FILE_UPLOADS["description"])
    assert "Do not upload it yourself" in send_file.description
    # OpenBot still refuses some files (413, 415): the suffix promises no size or type.
    suffix = send_file.description[len(SEND_FILE_UPLOADS["description"]):]
    assert "whatever" not in suffix
    assert "OpenBot's reason" in suffix
    # The definition the client sent is unchanged.
    assert "path" not in SEND_FILE_UPLOADS["parameters"]["properties"]
    assert adapter._file_sender(inp, options) is not None


@pytest.mark.parametrize("case", ["contents-only", "no-run-assertion", "not-configured", "native-recovery"])
async def test_send_file_is_offered_unchanged_unless_the_adapter_can_upload(make_input, case):
    tool = SEND_FILE_CONTENTS if case == "contents-only" else SEND_FILE_UPLOADS
    if case == "not-configured":
        adapter = ClaudeAgentAdapter(name="t")
    elif case == "native-recovery":
        adapter = openbot_adapter(native_child_recovery=object())
    else:
        adapter = openbot_adapter()
    inp = run_input(make_input, tool, run=None if case == "no-run-assertion" else RUN)
    options = adapter.build_options(inp)
    tools = await _tools_of(options)
    assert tools["send_file"].inputSchema == tool["parameters"]
    assert tools["send_file"].description == tool["description"]
    assert adapter._file_sender(inp, options) is None


def test_send_file_definition_keeps_metadata_extras_and_other_requirements():
    parameters = {"properties": {"name": {"type": "string"}, "content": {"type": "string"}, "fileId": {"type": "string"},
                                 "mimeType": {"type": "string"}},
                  "required": ["name", "content", "fileId", "mimeType"]}
    tool = Tool.model_validate({"name": "send_file", "description": "d", "parameters": parameters,
                                "metadata": {"owner": "openbot"}, "x-extra": 1})
    offered = send_file_tool_def(tool)
    assert offered.metadata == {"owner": "openbot"}
    assert offered.model_extra == {"x-extra": 1}
    assert offered.parameters["required"] == ["name", "mimeType"]
    assert offered.parameters["type"] == "object"  # declared when the client left it out
    assert offered.parameters["properties"]["path"]["type"] == ["string", "null"]
    assert "path" not in tool.parameters["properties"]


def test_a_send_file_that_is_not_openbots_is_left_alone():
    assert offers_file_id({"name": "send_file", "parameters": {"type": "object", "properties": {"name": {}}}}) is False
    assert offers_file_id({"name": "other", "parameters": UPLOADS_SCHEMA}) is False


async def test_download_offered_only_with_openbot_and_a_run_assertion(make_input):
    adapter = openbot_adapter()
    with_run = adapter.build_options(run_input(make_input, SEND_FILE_CONTENTS))
    tools = await _tools_of(with_run)
    assert "openbot_download_attachment" in tools
    assert tools["openbot_download_attachment"].inputSchema["properties"]["save_as"]["type"] == ["string", "null"]
    assert DOWNLOAD_FULL_NAME in with_run.allowed_tools
    # Without tools of its own the run is offered the download too.
    assert "openbot_download_attachment" in await _tools_of(adapter.build_options(run_input(make_input)))
    without_run = adapter.build_options(run_input(make_input, SEND_FILE_CONTENTS, run=None))
    assert "openbot_download_attachment" not in await _tools_of(without_run)
    unconfigured = ClaudeAgentAdapter(name="t").build_options(run_input(make_input, SEND_FILE_CONTENTS))
    assert "openbot_download_attachment" not in await _tools_of(unconfigured)


async def test_each_run_gets_a_client_bound_to_its_own_run_assertion(monkeypatch, make_input, workdir):
    created = []

    class Worker:
        def __init__(self, thread, options):
            created.append(options)

        async def start(self): pass
        async def stop(self, timeout=None): pass
        def is_alive(self): return True

        async def query(self, prompt, session_id):
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                                session_id="native")

    monkeypatch.setattr(adapter_module, "SessionWorker", Worker)
    attachments = {"att-1": ("a.txt", b"hi")}
    fake = FakeOpenBot(attachments)
    adapter = openbot_adapter(options={"cwd": str(workdir)})
    assert adapter._openbot is not None
    adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake))
    built = capture_servers(adapter)
    try:
        # The thread's second run resumes the first run's session.
        import claude_agent_sdk
        monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda *args, **kwargs: object())
        for run in ("run-one", "run-two"):
            inp = make_input(messages=[{"id": f"u-{run}", "role": "user", "content": "hi"}],
                             forwarded_props={"openbotRun": run})
            assert [e.type async for e in adapter.run(inp)][-1] == EventType.RUN_FINISHED
    finally:
        await adapter.shutdown()
    assert len(created) == 2
    for servers in built:
        await _call_tool(servers["ag_ui"]["instance"], "openbot_download_attachment", {"attachment_id": "att-1"})
    assert [headers[HEADERS["run"]] for headers in fake.downloads] == ["run-one", "run-two"]


# ── settings ──

def test_configuration_defaults_from_environment(monkeypatch):
    monkeypatch.setenv("OPENBOT_URL", "https://openbot.example/")
    monkeypatch.setenv("OPENBOT_AGENT_TOKEN", TOKEN + "\n")
    adapter = ClaudeAgentAdapter(name="t")
    assert adapter._openbot.url == "https://openbot.example"
    assert adapter._openbot.token == TOKEN
    monkeypatch.delenv("OPENBOT_URL")
    assert ClaudeAgentAdapter(name="t")._openbot is None


@pytest.mark.parametrize("tool_url, base", [
    ("https://openbot.example/api/agent-tools/call", "https://openbot.example"),
    ("https://openbot.example/api/agent-tools/call/", "https://openbot.example"),
    ("https://host.example/openbot/api/agent-tools/call", "https://host.example/openbot"),
    ("https://openbot.example:8443/somewhere/else", "https://openbot.example:8443"),
])
def test_the_base_url_falls_back_to_the_tool_call_url(monkeypatch, tool_url, base):
    monkeypatch.setenv("OPENBOT_TOOL_URL", tool_url)
    assert OpenBotConnection.from_settings(None, TOKEN).url == base
    monkeypatch.setenv("OPENBOT_URL", "https://wins.example")
    assert OpenBotConnection.from_settings(None, TOKEN).url == "https://wins.example"


@pytest.mark.parametrize("url, token", [("https://openbot.test", None), (None, TOKEN), ("", TOKEN)])
def test_half_configured_openbot_is_off_with_a_warning(caplog, url, token):
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        assert OpenBotConnection.from_settings(url, token) is None
    assert "OPENBOT_URL" in caplog.text and "OPENBOT_AGENT_TOKEN" in caplog.text


@pytest.mark.parametrize("url, says", [
    ("openbot.test", r"http\(s\) URL"),
    ("ftp://openbot.test", r"http\(s\) URL"),
    ("https://", r"http\(s\) URL"),
    ("https://openbot.test/?tenant=1", "query or fragment"),
    ("https://openbot.test/#x", "query or fragment"),
    ("https://user:secret@openbot.test", "user name or password"),
    ("https://openbot.test:99999", "invalid port"),
])
@pytest.mark.parametrize("with_token", [True, False])
def test_malformed_openbot_url_is_rejected_at_construction(url, says, with_token):
    with pytest.raises(ValueError, match=says):
        ClaudeAgentAdapter(name="t", openbot_url=url, openbot_agent_token=TOKEN if with_token else None)


def test_malformed_tool_call_url_is_rejected_naming_it(monkeypatch):
    monkeypatch.setenv("OPENBOT_TOOL_URL", "openbot.example/api/agent-tools/call")
    with pytest.raises(ValueError, match="OPENBOT_TOOL_URL"):
        OpenBotConnection.from_settings(None, TOKEN)


@pytest.mark.parametrize("tool_url", ["https://openbot.example/api/agent-tools/call?v=1",
                                      "https://openbot.example/api/agent-tools/call#frag"])
def test_a_tool_call_url_with_a_query_still_gives_the_base(monkeypatch, tool_url):
    monkeypatch.setenv("OPENBOT_TOOL_URL", tool_url)
    conn = OpenBotConnection.from_settings(None, TOKEN)
    assert conn is not None and conn.url == "https://openbot.example"


@pytest.mark.parametrize("tool_url", ["https://openbot.example/api/agent-tools/call?v=1",
                                      "openbot.example/api/agent-tools/call", "https://openbot.example:99999/x"])
def test_a_tool_call_url_without_a_token_never_fails_construction(monkeypatch, caplog, tool_url):
    # OPENBOT_TOOL_URL is set for OpenBot's /call route; without a token file
    # transfer is off anyway, so its spelling must not stop the adapter.
    monkeypatch.setenv("OPENBOT_TOOL_URL", tool_url)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        assert ClaudeAgentAdapter(name="t")._openbot is None
    assert caplog.text == ""


@pytest.mark.parametrize("url, token", [("", ""), ("  ", ""), ("", None), (None, "")])
def test_an_empty_argument_reads_nothing_from_the_environment(monkeypatch, url, token):
    monkeypatch.setenv("OPENBOT_URL", "https://env.example")
    monkeypatch.setenv("OPENBOT_TOOL_URL", "https://tool.example/api/agent-tools/call")
    monkeypatch.setenv("OPENBOT_AGENT_TOKEN", TOKEN)
    assert OpenBotConnection.from_settings(url, token) is None


def test_a_bad_token_argument_is_named_as_the_argument():
    with pytest.raises(ValueError, match="openbot_agent_token"):
        OpenBotConnection.from_settings("https://openbot.test", "two words")


def test_the_connection_never_shows_its_token_and_cannot_be_changed():
    conn = OpenBotConnection.from_settings("https://openbot.test", TOKEN)
    assert TOKEN not in repr(conn) and TOKEN not in str(conn)
    with pytest.raises(dataclasses.FrozenInstanceError):
        conn.token = "other"  # type: ignore[misc]


@pytest.mark.parametrize("token", ["two words", "tab\there", "t\u00f6ken", "nul\x00"])
def test_a_token_that_cannot_be_a_header_is_rejected_at_construction(token):
    with pytest.raises(ValueError, match="openbot_agent_token"):
        OpenBotConnection.from_settings("https://openbot.test", token)


def test_openbot_url_is_trimmed():
    assert OpenBotConnection.from_settings(" https://openbot.test/ ", TOKEN).url == "https://openbot.test"


@pytest.mark.parametrize("value", [123, ["x"], "a\nb", " padded", "two words", "\u00e9", "a\x0bb", "nul\x00", "", None])
def test_unusable_run_assertion_is_none(make_input, value):
    assert run_assertion_of(make_input(forwarded_props={"openbotRun": value, "other": 1})) is None


def test_run_assertion_is_read_from_forwarded_props_only(make_input):
    assert run_assertion_of(make_input(forwarded_props={"openbotRun": RUN})) == RUN
    assert run_assertion_of(make_input(forwarded_props=["openbotRun"])) is None


# ── download ──

def download_tool(handler, workdir):
    return create_download_tool(connection(handler), RUN, str(workdir))


async def test_download_writes_attachment_under_workdir(workdir):
    fake = FakeOpenBot({CONTRACT["download"]["attachmentId"]: ("r\u00e9sum\u00e9.md", b"# CV")})
    saved, size = await download_attachment(connection(fake), RUN, workdir, CONTRACT["download"]["attachmentId"])
    assert saved == workdir.resolve() / "attachments" / "r\u00e9sum\u00e9.md"
    assert saved.read_bytes() == b"# CV" and size == 4
    assert fake.downloads[0][HEADERS["agentToken"]] == TOKEN
    assert fake.downloads[0][HEADERS["run"]] == RUN
    assert fake.downloads[0]["accept-encoding"] == "identity"
    # Only GET: OpenBot answers HEAD with 405.
    assert [method for method, _ in fake.requests] == ["GET"]


async def test_a_large_download_without_content_length_is_read_to_the_end(workdir):
    data = bytes(range(256)) * 40
    fake = FakeOpenBot({"att-1": ("big.bin", data)}, whole_up_to=1024)
    saved, size = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved.read_bytes() == data and size == len(data)


async def test_a_download_shorter_than_its_content_length_is_refused_and_removed(workdir):
    async def short(request):
        return httpx.Response(200, content=streamed(b"abcd"), headers={"content-length": "10"})

    with pytest.raises(FileRefused, match="4 of 10 bytes"):
        await download_attachment(connection(short), RUN, workdir, "att-1")
    # Nothing is left behind, not even the directory the download made.
    assert not (workdir / "attachments").exists()


async def test_a_download_the_server_cuts_off_is_refused_and_removed(workdir):
    async def cut(request):
        async def body():
            yield b"abc"
            raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")
        return httpx.Response(200, content=body())

    with pytest.raises(FileRefused, match="was cut off"):
        await download_attachment(connection(cut), RUN, workdir, "att-1")
    # Nothing is left behind, not even the directory the download made.
    assert not (workdir / "attachments").exists()


@pytest.mark.parametrize("problem", CONTRACT["download"]["refusals"], ids=lambda p: f"{p['status']}-{p['detail'][:12]}")
async def test_a_refused_download_shows_the_problem_detail_only(workdir, problem):
    async def refuse(request):
        return problem_response(problem)

    result = await download_tool(refuse, workdir).handler({"attachment_id": "att-1"})
    text = result["content"][0]["text"]
    expected = f"Not downloaded: OpenBot answered {problem['status']}: {problem['detail']}"
    if problem["retryable"]:
        expected += " It may work if you try again."
    assert result["is_error"] is True
    assert text == expected + " Nothing was downloaded."
    assert problem["traceId"] not in text
    assert not (workdir / "attachments").exists()


async def test_download_save_as_cannot_escape_workdir(workdir):
    fake = FakeOpenBot({"att-1": ("data.zip", b"zip")})
    with pytest.raises(FileRefused, match="outside the working directory"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", "../evil.zip")
    assert not (workdir.parent / "evil.zip").exists()
    assert fake.downloads == []


async def test_download_tool_reports_saved_path(workdir):
    fake = FakeOpenBot({"att-9": ("sheet.xlsx", b"xlsx")})
    tool = download_tool(fake, workdir)
    result = await tool.handler({"attachment_id": "att-9", "save_as": "in/sheet.xlsx"})
    assert result["content"][0]["text"] == f"Saved to {Path('in', 'sheet.xlsx')} (4 bytes)."
    assert (workdir / "in" / "sheet.xlsx").read_bytes() == b"xlsx"
    by_default = await tool.handler({"attachment_id": "att-9", "save_as": None})
    assert by_default["content"][0]["text"] == f"Saved to {Path('attachments', 'sheet.xlsx')} (4 bytes)."


async def test_a_taken_default_name_is_numbered_and_an_explicit_one_refused(workdir):
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    (workdir / "attachments").mkdir()
    (workdir / "attachments" / "a.txt").write_bytes(b"old")
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved.name == "a (2).txt" and (workdir / "attachments" / "a.txt").read_bytes() == b"old"
    with pytest.raises(FileRefused, match="already exists"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", "attachments/a.txt")
    assert (workdir / "attachments" / "a.txt").read_bytes() == b"old"


@pytest.mark.parametrize("save_as", ["in/", "existing", "."])
async def test_save_as_a_directory_saves_into_it(workdir, save_as):
    (workdir / "existing").mkdir()
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1", save_as)
    assert saved == (workdir / save_as).resolve() / "a.txt"
    assert saved.read_bytes() == b"hi"


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
async def test_a_directory_swapped_for_a_symlink_is_not_written_through(monkeypatch, workdir):
    outside = workdir.parent / "outside"
    outside.mkdir()
    (workdir / "attachments").symlink_to(outside, target_is_directory=True)
    monkeypatch.setattr(openbot_files, "_save_target", lambda root, given: (root / "attachments", True))
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    with pytest.raises(FileRefused, match="turned out to be outside the working directory"):
        await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert list(outside.iterdir()) == []


def _download_in_its_own_thread(*args, timeout=10):
    """download_attachment run on a loop of its own, so a hang fails the test instead of freezing it."""
    outcome = {}

    def run():
        try:
            outcome["result"] = asyncio.run(download_attachment(*args))
        except BaseException as error:  # reported to the test below
            outcome["error"] = error

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(timeout)
    assert not thread.is_alive(), "download_attachment did not return"
    if "error" in outcome:
        raise outcome["error"]
    return outcome["result"]


@pytest.mark.parametrize("stem_bytes", [249, 250, 251])
def test_a_taken_name_of_the_longest_length_is_still_numbered(workdir, stem_bytes):
    name = "a" * stem_bytes + ".txt"  # 253 to 255 bytes, all of which OpenBot keeps
    fake = FakeOpenBot({"att-1": (name, b"one"), "att-2": (name, b"two"), "att-3": (name, b"three")})
    saved = [_download_in_its_own_thread(connection(fake), RUN, workdir, f"att-{n}")[0] for n in (1, 2, 3)]
    assert len({path.name for path in saved}) == 3
    assert all(len(path.name.encode()) <= MAX_NAME_BYTES and path.suffix == ".txt" for path in saved)
    assert [path.read_bytes() for path in saved] == [b"one", b"two", b"three"]
    assert saved[0].name == name


async def test_downloads_of_the_same_name_at_once_keep_both_files(workdir):
    data = {f"att-{n}": ("report.pdf", bytes([n]) * 300) for n in range(1, 5)}
    fake = FakeOpenBot(data)
    results = await asyncio.gather(*(download_attachment(connection(fake), RUN, workdir, key) for key in data))
    assert len({path for path, _ in results}) == 4
    assert sorted(path.read_bytes() for path, _ in results) == sorted(body for _, body in data.values())


async def test_the_download_touches_the_file_system_off_the_event_loop(monkeypatch, workdir):
    on_loop = []
    loop_thread = threading.current_thread()
    calls = ("mkdir", "open", "stat", "rename", "unlink", "rmdir")
    real = {call: getattr(os, call) for call in calls}
    for call in calls:
        def recording(*args, _call=call, **kwargs):
            if threading.current_thread() is loop_thread:
                on_loop.append((_call, args[:1]))
            return real[_call](*args, **kwargs)

        monkeypatch.setattr(os, call, recording)
    # The recording wrappers keep the dir_fd support of what they wrap.
    monkeypatch.setattr(os, "supports_dir_fd", os.supports_dir_fd | {getattr(os, call) for call in calls
                                                                       if real[call] in os.supports_dir_fd})
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi"), "att-2": ("a.txt", b"again")})
    await download_attachment(connection(fake), RUN, workdir, "att-1")
    await download_attachment(connection(fake), RUN, workdir, "att-2", "in/b.txt")
    assert on_loop == []


async def test_directories_are_not_made_through_a_symlink_swapped_in_after_the_check(monkeypatch, workdir):
    outside = workdir.parent / "outside"
    outside.mkdir()
    (workdir / "in").mkdir()
    real_save_target = openbot_files._save_target

    def swap_after_check(root, given):
        checked = real_save_target(root, given)
        (workdir / "in").rmdir()
        (workdir / "in").symlink_to(outside, target_is_directory=True)
        return checked

    monkeypatch.setattr(openbot_files, "_save_target", swap_after_check)
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    with pytest.raises(FileRefused, match="outside the working directory"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", "in/sub/a.txt")
    assert list(outside.iterdir()) == []


async def test_a_refused_download_leaves_no_directories_it_made(workdir):
    async def cut(request):
        async def body():
            yield b"abc"
            raise httpx.RemoteProtocolError("peer closed connection")
        return httpx.Response(200, content=body())

    (workdir / "kept").mkdir()
    with pytest.raises(FileRefused, match="was cut off"):
        await download_attachment(connection(cut), RUN, workdir, "att-1", "kept/new/deeper/a.bin")
    assert list(workdir.iterdir()) == [workdir / "kept"]
    assert list((workdir / "kept").iterdir()) == []


def test_unreadable_proxy_settings_are_named_and_never_escape_the_download_tool(monkeypatch, workdir):
    # httpx cannot read a NO_PROXY entry such as "http://[::1" and raises
    # InvalidURL while building the client (only without a transport of its own).
    monkeypatch.setenv("NO_PROXY", "http://[::1")
    bare = OpenBotConnection(url="https://openbot.test", token=TOKEN)
    tool = create_download_tool(bare, RUN, workdir)
    result = asyncio.run(tool.handler({"attachment_id": "att-1"}))
    assert result["is_error"] is True
    text = result["content"][0]["text"]
    assert "proxy settings" in text and "NO_PROXY" in text and "Nothing was downloaded" in text


@pytest.mark.parametrize("variable", ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"])
def test_an_unreadable_proxy_setting_never_shows_its_login(monkeypatch, workdir, caplog, variable):
    # httpx's own error quotes part of the setting: with a "/" in the password
    # it reads the password as a port ("Invalid port: 's3cret'").
    for name in ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"):
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.lower(), raising=False)
    monkeypatch.setenv(variable, "http://user:s3cret/x@proxy.example")
    bare = OpenBotConnection(url="https://openbot.test", token=TOKEN)
    tool = create_download_tool(bare, RUN, workdir)
    with caplog.at_level(logging.DEBUG):
        result = asyncio.run(tool.handler({"attachment_id": "att-1"}))
    text = result["content"][0]["text"]
    assert result["is_error"] is True and "proxy settings" in text
    assert "s3cret" not in text and "user" not in text
    assert not any("s3cret" in record.getMessage() for record in caplog.records)


@pytest.mark.parametrize("no_proxy", [None, "[::1]"], ids=["no-NO_PROXY", "bracketed-NO_PROXY"])
@pytest.mark.parametrize("proxy, secret", [
    ("http://user:s3cret/x@proxy.example", "s3cret"),  # httpx: "Invalid port: 's3cret'"
    ("ftp://s3cret@proxy.example", "s3cret"),  # httpx: a ValueError naming the URL, its user name included
], ids=["slash-in-password", "unknown-scheme"])
async def test_an_unreadable_proxy_setting_stays_out_of_results_and_logs(monkeypatch, workdir, caplog, no_proxy, proxy,
                                                                         secret):
    # With a bracketed IPv6 address in NO_PROXY the adapter reads the proxies again itself.
    for name in ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"):
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.lower(), raising=False)
    monkeypatch.setenv("HTTPS_PROXY", proxy)
    if no_proxy:
        monkeypatch.setenv("NO_PROXY", no_proxy)
    (workdir / "a.txt").write_text("hi")
    bare = OpenBotConnection(url="https://openbot.test", token=TOKEN)
    sender = FileSender(workdir, bare, RUN)
    with caplog.at_level(logging.DEBUG):
        result = await create_download_tool(bare, RUN, workdir).handler({"attachment_id": "att-1"})
        assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    text = result["content"][0]["text"]
    assert result["is_error"] is True
    formatter = logging.Formatter()  # with the traceback, when a record carries one
    for shown in (text, reason, *(formatter.format(record) for record in caplog.records)):
        assert secret not in shown
    for told in (text, reason):
        assert "proxy settings" in told and "HTTPS_PROXY" in told


async def test_a_second_error_over_the_proxies_does_not_log_the_first(monkeypatch, workdir, caplog):
    # The proxies are read again after httpx's first error, which quotes the login; that can fail in another way.
    def fails():
        raise ImportError("Using SOCKS proxy, but the 'socksio' package is not installed.")

    for name in ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"):
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.lower(), raising=False)
    monkeypatch.setenv("HTTPS_PROXY", "ftp://s3cret@proxy.example")
    monkeypatch.setattr(openbot_files, "_proxy_mounts_unbracketed", fails)
    bare = OpenBotConnection(url="https://openbot.test", token=TOKEN)
    with caplog.at_level(logging.DEBUG):
        result = await create_download_tool(bare, RUN, workdir).handler({"attachment_id": "att-1"})
    assert result["is_error"] is True
    shown = [logging.Formatter().format(record) for record in caplog.records]
    assert any("socksio" in text for text in shown)
    assert not any("s3cret" in text for text in (*shown, result["content"][0]["text"]))


async def test_unreadable_proxy_settings_refuse_an_upload_naming_them(monkeypatch, workdir, caplog):
    monkeypatch.setenv("NO_PROXY", "http://[::1")
    (workdir / "a.txt").write_text("hi")
    sender = FileSender(workdir, OpenBotConnection(url="https://openbot.test", token=TOKEN), RUN)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "proxy settings" in reason and "NO_PROXY" in reason and "Nothing was sent" in reason
    assert not any(record.exc_info for record in caplog.records), "a settings problem is not an adapter fault"


async def test_download_failures_are_logged(workdir, caplog):
    fake = FakeOpenBot({})
    tool = download_tool(fake, workdir)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        result = await tool.handler({"attachment_id": "missing-1"})
    assert result["is_error"] is True
    assert "missing-1" in caplog.text and "404" in caplog.text


async def test_download_refuses_ids_that_leave_the_files_endpoint(workdir):
    """``..``, ``.``, URL syntax and anything outside the id alphabet would name another endpoint."""
    seen = []

    async def anything(request):
        seen.append(request.url.path)
        return httpx.Response(200, content=b"other endpoint")

    tool = download_tool(anything, workdir)
    for hostile in ["..", ".", "a/b", "../config", "a?x=1", "a#f", "a%2f", "a b", "\u00e9", "x" * 201]:
        result = await tool.handler({"attachment_id": hostile})
        assert result["is_error"] is True, hostile
        assert "not an attachment id" in result["content"][0]["text"], hostile
    assert seen == []
    assert not (workdir / "attachments").exists()


async def test_download_requests_exactly_the_files_path(workdir):
    paths = []

    async def record(request):
        paths.append(request.url.raw_path)
        return httpx.Response(200, content=streamed(b"x"))

    await download_attachment(connection(record), RUN, workdir, "Att_9-x")
    await download_attachment(connection(record), RUN, workdir, "y" * 200)
    assert paths == [b"/api/agent-tools/files/Att_9-x", b"/api/agent-tools/files/" + b"y" * 200]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permission bits")
@pytest.mark.parametrize("umask, mode", [(0o022, 0o644), (0o077, 0o600)])
async def test_download_permissions_follow_the_umask(workdir, umask, mode):
    previous = os.umask(umask)
    try:
        fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
        saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    finally:
        os.umask(previous)
    assert stat.S_IMODE(saved.stat().st_mode) == mode


@pytest.mark.parametrize("header, expected", [
    ('attachment; filename="report.pdf"', "report.pdf"),
    ("attachment; filename=report.pdf", "report.pdf"),
    ("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf", "r\u00e9sum\u00e9.pdf"),
    ("attachment; filename*=utf-8'en'r%C3%A9sum%C3%A9.pdf", "r\u00e9sum\u00e9.pdf"),
    ("attachment; filename*=iso-8859-1''caf%E9.txt", "caf\u00e9.txt"),
    ('attachment; filename="fallback.pdf"; filename*=UTF-8\'\'pr%C3%A9f%C3%A9r%C3%A9.pdf', "pr\u00e9f\u00e9r\u00e9.pdf"),
    ('attachment; filename="a;b.txt"', "a;b.txt"),
    ('attachment; filename="say \\"hi\\".txt"', 'say "hi".txt'),
    ('attachment; FILENAME="Upper.txt"', "Upper.txt"),
    ("attachment; filename*=UTF-8''%FF%FE.txt; filename=\"plain.txt\"", "plain.txt"),
    (CONTRACT["download"]["success"]["headers"]["content-disposition"], 'r\u00e9sum\u00e9 "v2".md'),
    ("attachment", None),
    ("", None),
    (None, None),
])
def test_content_disposition_names(header, expected):
    assert _name_from_disposition(header) == expected


def test_the_fake_builds_the_contract_disposition():
    expected = CONTRACT["download"]["success"]["headers"]["content-disposition"]
    assert disposition('r\u00e9sum\u00e9 "v2".md') == expected.encode("latin-1")


@pytest.mark.parametrize("name, expected", [
    ('r\u00e9sum\u00e9 "v2".md', 'r\u00e9sum\u00e9 "v2".md'),
    ("say \"hi\" \\ back.txt", "say \"hi\" \\ back.txt"),
    ("\u30e1\u30e2.txt", "__.txt"),
    ("\U0001f600 ok.pdf", "_ ok.pdf"),
    ("tab\there.txt", "tab_here.txt"),
    ("caf\u00e9 100% & more+.md", "caf\u00e9 100% & more+.md"),
])
def test_openbot_fallback_disposition_names(name, expected):
    """OpenBot's quoted fallback alone, raw Latin-1 with escapes, read as httpx hands it over."""
    response = httpx.Response(200, headers=[(b"content-disposition", fallback_only(disposition(name)))])
    assert _name_from_disposition(response.headers["content-disposition"]) == expected
    full = httpx.Response(200, headers=[(b"content-disposition", disposition(name))])
    assert _name_from_disposition(full.headers["content-disposition"]) == name.replace("\t", "_")


@pytest.mark.parametrize("hostile, expected", [
    ("../x", "x"),
    ("/etc/passwd", "passwd"),
    ("..\\x", "_x"),
    ("x\\\"y.txt", "x_\"y.txt"),
    ("", ""),
    ("..", ""),
    (".", ""),
    ("a\x00b.txt", "ab.txt"),
    ("x\x85y\u2028.txt", "xy.txt"),
    ("\x00", ""),
    ("dir/", ""),
    ("C:\\Windows\\evil.exe", "C__Windows_evil.exe"),
    ("C:evil.exe", "C_evil.exe"),
    ("notes.txt:hidden", "notes.txt_hidden"),
])
def test_safe_name_keeps_only_a_plain_file_name(hostile, expected):
    assert _safe_name(hostile) == expected


@pytest.mark.parametrize("served", ["../../etc/passwd", "/etc/passwd", "..\\..\\x", "..", "a\x00", "C:evil.exe"])
async def test_hostile_served_names_stay_in_attachments(workdir, served):
    fake = FakeOpenBot({"att-1": (served, b"data")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved.parent == workdir.resolve() / "attachments"
    assert ":" not in saved.name
    assert saved.read_bytes() == b"data"


@pytest.mark.parametrize("save_as", [5, ["a"], {"x": 1}, True])
async def test_non_string_save_as_is_a_tool_error(workdir, save_as):
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    result = await download_tool(fake, workdir).handler({"attachment_id": "att-1", "save_as": save_as})
    assert result["is_error"] is True
    assert "save_as" in result["content"][0]["text"]
    assert fake.downloads == []


@pytest.mark.parametrize("error", [ValueError("odd"), RuntimeError("Symlink loop"), OSError("disk full"), httpx.StreamError("s")])
async def test_download_failures_come_back_as_tool_errors(monkeypatch, workdir, error):
    async def failing(*args, **kwargs):
        raise error

    monkeypatch.setattr(openbot_files, "download_attachment", failing)
    result = await download_tool(FakeOpenBot(), workdir).handler({"attachment_id": "att-1"})
    assert result == {"content": [{"type": "text", "text": f"Not downloaded: {error}"}], "is_error": True}


async def test_download_refusal_speaks_of_a_download(workdir):
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    tool = download_tool(fake, workdir)
    text = (await tool.handler({"attachment_id": "att-1", "save_as": "../out.txt"}))["content"][0]["text"]
    assert "sent" not in text, text
    assert "Nothing was downloaded" in text, text


async def test_a_content_encoding_is_undone_so_the_attachment_itself_is_saved(workdir):
    original = b"hello, the attachment itself"
    seen = []

    async def compressed(request):
        seen.append(dict(request.headers))
        return httpx.Response(200, content=streamed(gzip.compress(original)), headers={
            "content-encoding": "gzip", "content-length": str(len(gzip.compress(original))),
            "content-disposition": 'attachment; filename="a.txt"',
        })

    saved, size = await download_attachment(connection(compressed), RUN, workdir, "att-1")
    assert saved.read_bytes() == original and size == len(original)
    assert seen[0]["accept-encoding"] == "identity"


async def test_redirect_is_refused_naming_where_it_pointed(workdir):
    calls = []

    async def redirect(request):
        calls.append(str(request.url))
        return httpx.Response(302, headers={"location": "https://storage.example/blob?sig=1"})

    result = await download_tool(redirect, workdir).handler({"attachment_id": "att-1"})
    text = result["content"][0]["text"]
    assert result["is_error"] is True
    assert "redirect" in text and "https://storage.example/blob?***" in text
    assert len(calls) == 1
    assert not (workdir / "attachments").exists()


async def test_a_3xx_without_a_location_is_not_called_a_redirect(workdir):
    async def not_modified(request):
        return httpx.Response(304)

    text = (await download_tool(not_modified, workdir).handler({"attachment_id": "att-1"}))["content"][0]["text"]
    assert text.startswith("Not downloaded: OpenBot answered 304:") and "redirect" not in text


async def test_oversized_download_is_stopped_and_removed(workdir, monkeypatch):
    monkeypatch.setattr(openbot_files, "DOWNLOAD_LIMIT_BYTES", 10)

    async def chunked(request):
        async def body():
            for _ in range(5):
                yield b"x" * 4
        return httpx.Response(200, content=body(), headers={"content-disposition": 'attachment; filename="big.bin"'})

    with pytest.raises(FileRefused, match="larger than 10 bytes"):
        await download_attachment(connection(chunked), RUN, workdir, "att-1")
    # Nothing is left behind, not even the directory the download made.
    assert not (workdir / "attachments").exists()


async def test_a_download_of_exactly_the_limit_is_saved(workdir, monkeypatch):
    monkeypatch.setattr(openbot_files, "DOWNLOAD_LIMIT_BYTES", 10)
    fake = FakeOpenBot({"att-1": ("edge.bin", b"x" * 10)})
    saved, size = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert size == 10 and saved.read_bytes() == b"x" * 10


async def test_declared_oversized_download_is_refused_before_anything_is_written(workdir, monkeypatch):
    monkeypatch.setattr(openbot_files, "DOWNLOAD_LIMIT_BYTES", 10)

    async def declares_more(request):
        # Declares more than the limit; the body itself would fit.
        return httpx.Response(200, content=streamed(b"x"), headers={"content-length": "11"})

    with pytest.raises(FileRefused, match="larger than 10 bytes"):
        await download_attachment(connection(declares_more), RUN, workdir, "att-1")
    assert not (workdir / "attachments").exists()


# ── round 2, X1: openbot_files.py fixes (FileSender, download, names, settings) ──

async def _until(condition, timeout=5.0):
    """Wait on the loop for ``condition()``; a bounded wait, so a regression fails instead of hanging."""
    for _ in range(int(timeout / 0.01)):
        if condition():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition never held")


def _files_under(root):
    return sorted(path.relative_to(root).as_posix() for path in root.rglob("*"))


@pytest.mark.parametrize("dir_fd_branch", [True, False], ids=["dir-fd", "by-path"])
async def test_a_download_cancelled_while_its_temp_file_is_opened_leaves_nothing(monkeypatch, workdir, dir_fd_branch):
    if not dir_fd_branch:
        monkeypatch.setattr(openbot_files, "_uses_dir_fd", lambda: False)
    (workdir / "kept").mkdir()
    entered, gate = threading.Event(), threading.Event()
    seen = {}
    closed = []
    real_close = os.close
    monkeypatch.setattr(os, "close", lambda fd: (closed.append(fd), real_close(fd))[1])
    real_open_temp = openbot_files._open_temp

    def slow_open_temp(directory, dir_fd):
        entered.set()
        gate.wait(5)
        # The directory descriptor this open is relative to must still be open.
        seen["dir_fd_closed_first"] = dir_fd is not None and dir_fd in closed
        return real_open_temp(directory, dir_fd)

    monkeypatch.setattr(openbot_files, "_open_temp", slow_open_temp)
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", "kept/a.txt"))
    try:
        await _until(entered.is_set)
        downloading.cancel()
        await asyncio.sleep(0.05)
    finally:
        gate.set()
    with pytest.raises(asyncio.CancelledError):
        await downloading
    await _until(lambda: "dir_fd_closed_first" in seen)
    await asyncio.sleep(0.05)  # any late close or unlink
    assert seen["dir_fd_closed_first"] is False
    assert _files_under(workdir) == ["kept"]


async def test_a_download_cancelled_while_its_directories_are_made_removes_them(monkeypatch, workdir):
    entered, gate = threading.Event(), threading.Event()
    real_make = openbot_files._make_dir_inside

    def slow_make(root, directory):
        made = real_make(root, directory)
        entered.set()
        gate.wait(5)
        return made

    monkeypatch.setattr(openbot_files, "_make_dir_inside", slow_make)
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", "new/deeper/a.txt"))
    try:
        await _until(entered.is_set)
        downloading.cancel()
        await asyncio.sleep(0.05)
    finally:
        gate.set()
    with pytest.raises(asyncio.CancelledError):
        await downloading
    await asyncio.sleep(0.05)
    assert _files_under(workdir) == []


async def test_a_download_cancelled_mid_write_unlinks_its_temp_file_only_once_closed(monkeypatch, workdir):
    # Windows (no dir_fd) cannot unlink a file that is still open: PermissionError.
    monkeypatch.setattr(openbot_files, "_uses_dir_fd", lambda: False)
    temp_fds = {}
    closed = set()
    real_close = os.close
    monkeypatch.setattr(os, "close", lambda fd: (closed.add(fd), real_close(fd))[1])
    real_open_temp = openbot_files._open_temp

    def recording_open_temp(directory, dir_fd):
        fd, temp = real_open_temp(directory, dir_fd)
        closed.discard(fd)
        temp_fds[temp] = fd
        return fd, temp

    real_unlink = Path.unlink

    def windows_unlink(self, missing_ok=False):
        if self.name in temp_fds and temp_fds[self.name] not in closed:
            raise PermissionError(13, "The process cannot access the file because it is being used", str(self))
        return real_unlink(self, missing_ok=missing_ok)

    entered, gate = threading.Event(), threading.Event()
    real_write_all = openbot_files._write_all

    def slow_write_all(fd, data):
        entered.set()
        gate.wait(5)
        real_write_all(fd, data)

    monkeypatch.setattr(openbot_files, "_open_temp", recording_open_temp)
    monkeypatch.setattr(Path, "unlink", windows_unlink)
    monkeypatch.setattr(openbot_files, "_write_all", slow_write_all)
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", "a.txt"))
    try:
        await _until(entered.is_set)
        downloading.cancel()
        await asyncio.sleep(0.05)
    finally:
        gate.set()
    with pytest.raises(asyncio.CancelledError):
        await downloading
    assert _files_under(workdir) == []


async def test_a_temp_file_that_cannot_be_removed_is_logged_and_the_refusal_still_stands(monkeypatch, workdir, caplog):
    monkeypatch.setattr(openbot_files, "_uses_dir_fd", lambda: False)
    real_unlink = Path.unlink

    def refusing_unlink(self, missing_ok=False):
        if self.name.startswith(".download-"):
            raise PermissionError(13, "in use", str(self))
        return real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", refusing_unlink)

    async def cut(request):
        async def body():
            yield b"abc"
            raise httpx.RemoteProtocolError("peer closed connection")
        return httpx.Response(200, content=body())

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"), \
            pytest.raises(FileRefused, match="was cut off"):
        await download_attachment(connection(cut), RUN, workdir, "att-1", "a.bin")
    assert any(".download-" in record.getMessage() and "in use" in record.getMessage() for record in caplog.records)


@pytest.mark.parametrize("dir_fd_branch", [True, False], ids=["dir-fd", "by-path"])
@pytest.mark.parametrize("save_as, file_in_the_way", [
    ("report.txt/", "report.txt"),
    ("in/x.bin", "in"),
    ("in/deeper/x.bin", "in"),
    (None, "attachments"),
])
async def test_a_file_where_a_directory_should_be_is_named_as_such(monkeypatch, workdir, dir_fd_branch, save_as,
                                                                  file_in_the_way):
    if not dir_fd_branch:
        monkeypatch.setattr(openbot_files, "_uses_dir_fd", lambda: False)
    (workdir / file_in_the_way).write_text("a file")
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    with pytest.raises(FileRefused) as refused:
        await download_attachment(connection(fake), RUN, workdir, "att-1", save_as)
    text = str(refused.value)
    assert f"{file_in_the_way} is a file, not a directory" in text and "outside" not in text
    assert text.endswith("Nothing was downloaded.")
    assert _files_under(workdir) == [file_in_the_way]


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
async def test_a_symlink_where_a_directory_should_be_is_still_called_outside(monkeypatch, workdir):
    # macOS answers ENOTDIR, as for a file, when O_NOFOLLOW meets a symbolic link with O_DIRECTORY.
    outside = workdir.parent / "outside"
    outside.mkdir()
    (workdir / "in").symlink_to(outside, target_is_directory=True)
    monkeypatch.setattr(openbot_files, "_save_target", lambda root, given: (root / "in" / "x.bin", False))
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    with pytest.raises(FileRefused, match="turned out to be outside the working directory"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", "in/x.bin")
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize("error", [httpx.ReadError("reset"), httpx.WriteError("broken pipe"),
                                   httpx.RemoteProtocolError("peer closed"), httpx.ReadError("")])
async def test_a_dropped_connection_never_blames_the_file_size(workdir, error):
    # OpenBot answers every size refusal with a 413 problem; a reset is not about size.
    (workdir / "big.bin").write_bytes(b"x" * 10)

    async def drops(request):
        raise error

    sender = FileSender(workdir, connection(drops), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "largest file" not in reason and "10 bytes" not in reason and "size" not in reason
    assert "ended while the file was being sent, before OpenBot answered" in reason
    assert f"({str(error) or type(error).__name__})" in reason and reason.endswith("Nothing was sent.")


@pytest.mark.parametrize("error, says", [
    (httpx.WriteTimeout("write timed out"), "stalled while the file was being sent (write timed out)"),
    (httpx.PoolTimeout("pool timed out"), "no connection to OpenBot came free in time (pool timed out)"),
    (httpx.ConnectTimeout("connect timed out"), "could not be reached in time (connect timed out)"),
    (httpx.ReadTimeout("read timed out"), "did not answer in time (read timed out)"),
])
async def test_each_kind_of_timeout_is_named_for_what_timed_out(workdir, error, says):
    (workdir / "a.txt").write_text("hi")

    async def times_out(request):
        raise error

    sender = FileSender(workdir, connection(times_out), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert says in reason and reason.endswith("Nothing was sent."), reason


@pytest.mark.parametrize("given, sent", [
    ("\ufeff", "data.bin"),                   # JavaScript's trim() empties it: OpenBot would answer 400
    ("\ufeff \u3000\ufeff", "data.bin"),
    ("\ufeffreport.txt\ufeff", "report.txt"),  # what OpenBot would keep anyway
    ("\ud800x.txt", "x.txt"),                 # a lone surrogate cannot be encoded
    ("\udfff", "data.bin"),
])
async def test_a_name_openbot_cannot_keep_falls_back_or_is_cleaned(workdir, caplog, given, sent):
    (workdir / "data.bin").write_bytes(b"x")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    with caplog.at_level(logging.INFO, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"name": given, "path": "data.bin"}) == {"fileId": file_id(1)}
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == sent
    assert not any(record.levelno >= logging.WARNING for record in caplog.records)


def test_names_are_trimmed_of_every_python_whitespace_and_the_byte_order_mark():
    every = {chr(point) for point in range(sys.maxunicode + 1) if chr(point).isspace()}
    assert set(openbot_files._NAME_PADDING) == every | {"\ufeff"}


@pytest.mark.parametrize("make", [lambda name: upload_name(name, "x"), _safe_name], ids=["upload", "served"])
def test_trimming_a_long_padded_name_takes_linear_time(make):
    # Padding followed by another character once took time quadratic in its length (a regex retrying
    # from every space): seconds for this name, on the event loop.
    name = "x" + " " * 50_000 + "y"
    started = time.perf_counter()
    assert make(name) == "x"  # cut to 255 bytes, then trimmed
    assert time.perf_counter() - started < 1.0


def test_a_cut_name_never_ends_in_a_byte_order_mark():
    cut = upload_name("n" * 245 + "\ufeff" * 3 + ".txt", "x")  # the cut falls after two of the marks
    assert cut == "n" * 245 + ".txt"


@pytest.mark.parametrize("file_id_schema", [
    {"not": {}},
    {"const": "x"},
    {"enum": ["a", "b"]},
    {"type": "string", "maxLength": 0},
    {"type": "string", "maxLength": 35},
    {"type": "string", "minLength": 37},
    {"type": "string", "pattern": "^$"},
    {"type": "string", "pattern": "("},
    {"anyOf": [{"type": "integer"}]},
    {"type": "string", "$ref": "#/$defs/id"},
    {"type": "string", "format": "email"},
    {"type": "string", "maxLength": "36"},
])
def test_a_file_id_schema_that_would_refuse_the_uploaded_id_is_offered_no_path(file_id_schema):
    assert offers_file_id({"name": "send_file", "parameters": {
        "type": "object", "properties": {"name": {}, "fileId": file_id_schema}}}) is False


@pytest.mark.parametrize("file_id_schema", [
    {"type": "string", "minLength": 1, "maxLength": 36},
    {"description": "an id", "title": "fileId", "examples": ["x"]},
])
def test_a_file_id_schema_that_takes_a_uuid_is_offered_a_path(file_id_schema):
    assert offers_file_id({"name": "send_file", "parameters": {
        "type": "object", "properties": {"name": {}, "fileId": file_id_schema}}}) is True


@pytest.mark.parametrize("keyword, value", [
    ("enum", [{"name": "a"}]),
    ("const", {"name": "a"}),
    ("patternProperties", {"^p": {"type": "integer"}}),
])
def test_object_keywords_that_could_refuse_a_path_leave_send_file_unchanged(keyword, value):
    assert offers_file_id({"name": "send_file", "parameters": {
        "type": "object", "properties": {"name": {}, "fileId": {"type": "string"}}, keyword: value}}) is False


@pytest.mark.skipif(sys.platform == "win32", reason="a file open on Windows cannot be deleted")
async def test_a_file_deleted_while_it_is_opened_is_refused(monkeypatch, workdir):
    target = workdir / "gone.txt"
    target.write_text("hi")
    real_open = os.open

    def open_then_delete(path, flags, *args, **kwargs):
        fd = real_open(path, flags, *args, **kwargs)
        if Path(path) == target.resolve():
            os.remove(path)
        return fd

    monkeypatch.setattr(os, "open", open_then_delete)
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "gone.txt"}) is None
    assert await refusal_of(sender, "tc1") == "gone.txt was deleted while it was being opened. Nothing was sent."
    assert fake.uploads == []


def test_a_malformed_tool_call_url_is_named_as_configured(monkeypatch):
    monkeypatch.setenv("OPENBOT_TOOL_URL", "garbage-value")
    with pytest.raises(ValueError, match="OPENBOT_TOOL_URL") as raised:
        OpenBotConnection.from_settings(None, TOKEN)
    assert "garbage-value" in str(raised.value)


@pytest.mark.parametrize("setting", ["OPENBOT_URL", "OPENBOT_TOOL_URL"])
def test_a_url_setting_with_a_password_never_shows_the_password(monkeypatch, setting):
    monkeypatch.setenv(setting, "https://user:s3cret@openbot.example/api/agent-tools/call")
    with pytest.raises(ValueError, match="user name or password") as raised:
        OpenBotConnection.from_settings(None, TOKEN)
    assert "s3cret" not in str(raised.value) and "openbot.example" in str(raised.value)


@pytest.mark.parametrize("url", [
    "https://TOKEN-s3cret@openbot.example/api",
    "https://TOKEN-s3cret:@openbot.example/api",
    "https://user:TOKEN-s3cret@openbot.example/api",
    "https://TOKEN-s3cret@[::1",
    "https://user:TOKEN-s3cret@[::1",
], ids=["user-only", "user-empty-password", "user-and-password", "unparseable-user-only", "unparseable-password"])
def test_a_url_setting_shown_in_an_error_drops_everything_before_the_at(url):
    shown = openbot_files._shown_setting(url)
    assert "TOKEN" not in shown and "s3cret" not in shown and "user" not in shown
    assert "openbot.example" in shown or "[::1" in shown
    with pytest.raises(ValueError) as raised:
        OpenBotConnection.from_settings(url=url, token=TOKEN)
    assert "TOKEN" not in str(raised.value) and "s3cret" not in str(raised.value)


@pytest.mark.parametrize("url, shown", [
    # A login, however the rest of the URL reads.
    ("user:s3cret@openbot.example", "***@openbot.example"),
    ("http:user:s3cret@openbot.example/api", "http:***@openbot.example/api"),
    ("https:/user:s3cret@openbot.example", "https:/***@openbot.example"),
    ("//user:s3cret@openbot.example", "//***@openbot.example"),
    ("user://s3cret@openbot.example", "***@openbot.example"),
    ("https://user:x/s3cret@openbot.example/api", "https://***@openbot.example/api"),
    ("https://user:x@s3cret@openbot.example", "https://***@openbot.example"),
    ("https://user:s3cret%40openbot.example", "https://***@openbot.example"),
    # With a ? or # before the @, what follows may be a query as well as a host.
    ("https://user:x?s3cret@openbot.example", "https://***"),
    ("https://user:x#s3cret@openbot.example", "https://***"),
    ("https://openbot.example/cb?to=a@b.example&sig=s3cret", "https://***"),
    # No @: a port that is no number may be a password.
    ("https://user:s3cret", "https://user:***"),
    ("https://user:x/s3cret", "https://user:***"),
    ("user:s3cret", "user:***"),
    # Queries and fragments.
    ("https://openbot.example/api?token=s3cret", "https://openbot.example/api?***"),
    ("https://openbot.example/api#token=s3cret", "https://openbot.example/api#***"),
    ("https://[::1?token=s3cret", "https://[::1?***"),
    ("/login?next=s3cret", "/login?***"),
    # Nothing to hide.
    ("https://openbot.example:8443/api", "https://openbot.example:8443/api"),
    ("https://openbot.example:99999", "https://openbot.example:99999"),
    ("http://[::1]:3000/api", "http://[::1]:3000/api"),
    ("https://[::1", "https://[::1"),
    ("ftp://openbot.example/api", "ftp://openbot.example/api"),
    ("openbot.example:3000", "openbot.example:3000"),
    ("garbage-value", "garbage-value"),
])
def test_a_shown_url_hides_logins_queries_and_fragments(url, shown):
    assert openbot_files._shown_setting(url) == shown


@pytest.mark.parametrize("url", [
    "user:s3cret@openbot.example", "http:user:s3cret@openbot.example", "https://user:x/s3cret@openbot.example",
    "https://user:x?s3cret@openbot.example", "https://user:x#s3cret@openbot.example",
    "https://openbot.example?token=s3cret", "https://user:s3cret",
])
@pytest.mark.parametrize("setting", ["OPENBOT_URL", "OPENBOT_TOOL_URL"])
def test_no_malformed_url_setting_shows_a_secret(monkeypatch, caplog, setting, url):
    monkeypatch.setenv(setting, url)
    with caplog.at_level(logging.DEBUG, logger="ag_ui_claude_sdk"):
        try:
            OpenBotConnection.from_settings(None, TOKEN)
        except ValueError as error:
            assert setting in str(error) and "s3cret" not in str(error)
        else:
            assert setting == "OPENBOT_TOOL_URL"  # its query is dropped, so it may still name an origin
    assert "s3cret" not in caplog.text


def test_the_tool_url_warning_shows_no_part_of_a_login_with_a_slash(monkeypatch, caplog):
    monkeypatch.setenv("OPENBOT_TOOL_URL", "https://s3cret/x@openbot.example/other")
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        OpenBotConnection.from_settings(None, TOKEN)
    assert "OPENBOT_TOOL_URL does not end in" in caplog.text and "s3cret" not in caplog.text


REDIRECTS = [
    ("https://user:s3cret@storage.example/blob", "https://***@storage.example/blob"),
    ("https://storage.example/blob?sig=s3cret", "https://storage.example/blob?***"),
    ("/login#token=s3cret", "/login#***"),
]


@pytest.mark.parametrize("location, shown", REDIRECTS)
async def test_an_upload_redirect_is_shown_and_logged_without_secrets(workdir, caplog, location, shown):
    (workdir / "a.txt").write_text("hi")

    async def redirecting(request):
        return httpx.Response(307, headers={"location": location})

    sender = FileSender(workdir, connection(redirecting), RUN)
    with caplog.at_level(logging.DEBUG, logger="ag_ui_claude_sdk"):
        assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert f"redirect (307) to {shown}." in reason and "s3cret" not in reason
    assert f"(307) to {shown};" in caplog.text and "s3cret" not in caplog.text


@pytest.mark.parametrize("location, shown", REDIRECTS)
async def test_a_download_redirect_is_shown_and_logged_without_secrets(workdir, caplog, location, shown):
    async def redirecting(request):
        return httpx.Response(307, headers={"location": location})

    with caplog.at_level(logging.DEBUG, logger="ag_ui_claude_sdk"):
        result = await download_tool(redirecting, workdir).handler({"attachment_id": "att-1"})
    text = result["content"][0]["text"]
    assert f"redirect (307) to {shown}." in text and "s3cret" not in text
    assert shown in caplog.text and "s3cret" not in caplog.text


def test_the_send_file_definition_of_a_dict_keeps_its_extra_keys():
    tool = {**SEND_FILE_UPLOADS, "x-openbot": {"kept": True}}
    offered = send_file_tool_def(tool)
    assert type(offered) is dict and offered["x-openbot"] == {"kept": True}
    assert "path" in offered["parameters"]["properties"] and "path" not in tool["parameters"]["properties"]


async def test_a_503_without_retryable_still_says_to_try_again(workdir):
    (workdir / "a.txt").write_text("hi")
    problem = {"type": "about:blank", "title": "Unavailable", "status": 503, "detail": "Storage is down."}
    sender = FileSender(workdir, connection(FakeOpenBot(refuse=problem)), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    assert await refusal_of(sender, "tc1") == (
        "OpenBot answered 503: Storage is down. It may work if you try again. Nothing was sent.")


async def test_the_first_close_reason_stands(workdir):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    waiting = asyncio.ensure_future(sender.refusal("tc1", 5))
    await asyncio.sleep(0)
    sender.close("The run reached its deadline. Nothing was sent.")
    sender.close("The run ended. Nothing was sent.")
    assert await waiting == "The run reached its deadline. Nothing was sent."
    assert await sender.prepare("tc2", {"path": "a.txt"}) is None
    assert await refusal_of(sender, "tc2") == "The run reached its deadline. Nothing was sent."


def test_no_ambient_proxy_setting_reaches_a_test():
    # httpx reads lowercase *_proxy before uppercase; a developer's no_proxy must not change a test.
    names = ("http_proxy", "https_proxy", "all_proxy", "no_proxy")
    assert [name for name in names + tuple(n.upper() for n in names) if name in os.environ] == []


# ── resuming a run after a send_file by path was deferred ──

def resuming_cli(seen, first_call, later_calls=()):
    """A SessionWorker for a thread's two runs.

    The first run makes ``first_call`` (``(tool_use_id, input)``), which the
    adapter defers. The resumed run replays it as the CLI does: the PreToolUse
    hooks run, then the call reaches the run's own ``ag_ui`` MCP server, which
    checks the input against the schema it offers. Then the resumed run makes
    ``later_calls`` (each ``(tool_use_id, input)``), as ``fake_cli`` does.
    """
    first = fake_cli([(*first_call, False)], seen)

    class Worker:
        def __init__(self, thread, options):
            self.options = options
            seen.setdefault("runs", []).append(options)
            self.first = first(thread, options) if len(seen["runs"]) == 1 else None

        async def start(self): pass
        async def stop(self, timeout=None): pass
        def is_alive(self): return True
        async def abandon_inflight(self, timeout): return True

        async def query(self, prompt, session_id):
            if self.first is not None:
                async for message in self.first.query(prompt, session_id):
                    yield message
                return
            yield SystemMessage(subtype="init", data={"session_id": "native"})
            tool_use_id, tool_input = first_call
            decision, reason = await run_pre_tool_use_hooks(self.options, tool_use_id, tool_input)
            seen.setdefault("replay", []).append((decision, reason))
            server = seen["servers"][-1]["ag_ui"]["instance"]
            answer = await _call_tool(server, "send_file", tool_input)
            text = "".join(getattr(block, "text", "") for block in answer.content)
            seen["replay"].append((answer.isError, text))
            yield UserMessage(content=[ToolResultBlock(tool_use_id=tool_use_id, content=text, is_error=answer.isError or None)])
            for later_id, later_input in later_calls:
                hooks = asyncio.ensure_future(run_pre_tool_use_hooks(self.options, later_id, later_input))
                yield AssistantMessage(content=[ToolUseBlock(id=later_id, name=SEND, input=later_input)], model="claude")
                decision, reason = await hooks
                seen.setdefault("later", []).append((decision, reason))
                if decision == "deny":
                    yield UserMessage(content=[ToolResultBlock(tool_use_id=later_id, content=reason, is_error=True)])
                elif decision == "defer":
                    yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                                        session_id="native", stop_reason="tool_deferred",
                                        # The adapter reads the CLI's deferred call as the dict the CLI sends.
                                        deferred_tool_use=cast(Any, {"id": later_id, "name": SEND, "input": later_input}))
                    return
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                                session_id="native")

    return Worker


async def resume_after_path_deferral(monkeypatch, make_input, workdir, *, resumed_props, configured_on_resume=True,
                                     later_calls=(), resumed_tools=(SEND_FILE_UPLOADS,), options=None):
    """Run 1 sends report.md by path and is deferred; run 2 resumes it with the client's result."""
    import claude_agent_sdk
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    seen = {}
    model_args = {"name": "report.md", "path": "report.md"}
    monkeypatch.setattr(adapter_module, "SessionWorker", resuming_cli(seen, ("tc1", model_args), later_calls))
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda *args, **kwargs: object())
    monkeypatch.setattr(claude_agent_sdk, "get_session_messages", lambda *args, **kwargs: [])
    adapter = openbot_adapter(options={"cwd": str(workdir), **(options or {})})
    assert adapter._openbot is not None
    adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake))
    seen["servers"] = capture_servers(adapter)
    user = {"id": "u", "role": "user", "content": "Send the report"}
    try:
        first = [e async for e in adapter.run(make_input(messages=[user], tools=[SEND_FILE_UPLOADS],
                                                         forwarded_props={"openbotRun": RUN}))]
        assert first[-1].type == EventType.RUN_FINISHED
        forwarded = streamed_args(first)
        assert forwarded == {"fileId": file_id(1)}
        if not configured_on_resume:
            adapter._openbot = None
        call = {"id": "tc1", "type": "function", "function": {"name": "send_file", "arguments": json.dumps(forwarded)}}
        second = [e async for e in adapter.run(make_input(run_id="run-2", messages=[
            user, {"id": "a", "role": "assistant", "toolCalls": [call]},
            {"id": "r", "role": "tool", "toolCallId": "tc1", "content": "Sent report.md."}],
            tools=list(resumed_tools), forwarded_props=resumed_props))]
        binding = adapter._memory_bindings.get("thread-1")
        seen["pending after"] = binding.pending if binding else None
    finally:
        await adapter.shutdown()
    return second, seen, fake


@pytest.mark.parametrize("resumed_props, configured", [({"openbotRun": "signed.run-2"}, True), ({}, True),
                                                       ({"openbotRun": "signed.run-2"}, False)],
                         ids=["with-run-assertion", "without-run-assertion", "openbot-off-on-resume"])
async def test_a_resumed_send_by_path_gets_the_clients_result_without_a_second_upload(
        monkeypatch, make_input, workdir, resumed_props, configured):
    events, seen, fake = await resume_after_path_deferral(
        monkeypatch, make_input, workdir, resumed_props=resumed_props, configured_on_resume=configured)

    # The replayed call is the model's own, with its path; it fits what run 2 offers,
    # is neither refused nor uploaded again, and gets the client's result.
    assert seen["replay"] == [("allow", None), (False, "Sent report.md.")], events[-1]
    assert len(fake.uploads) == 1
    assert events[-1].type == EventType.RUN_FINISHED
    assert seen["pending after"] is None
    # Nothing in run 2 shows the client the path.
    assert "report.md\"" not in json.dumps([e.model_dump() for e in events], default=str)


async def test_a_resumed_run_that_cannot_upload_refuses_a_new_send_by_path(monkeypatch, make_input, workdir):
    (workdir / "other.md").write_text("other")
    events, seen, fake = await resume_after_path_deferral(
        monkeypatch, make_input, workdir, resumed_props={},
        later_calls=[("tc2", {"name": "other.md", "path": "other.md"}),
                     ("tc3", {"name": "notes.md", "content": "# Notes"})])

    [(decision, reason), contents] = seen["later"]
    assert decision == "deny"
    assert "openbotRun" in reason and "contents" in reason and "Nothing was sent" in reason
    # A send by contents is the client's as usual.
    assert contents == ("defer", None)
    assert len(fake.uploads) == 1
    # The refused call is held back like any refused send_file: no tool call
    # events, no result, no snapshot entry, no content block, never its path.
    assert tool_events(events, "tc2") == []
    assert "other.md" not in json.dumps([e.model_dump() for e in events], default=str)
    calls, results = snapshot_calls(events)
    assert "tc2" not in [call.id for call in calls] and "tc2" not in [r.tool_call_id for r in results]
    finished = events[-1]
    assert isinstance(finished, RunFinishedEvent) and isinstance(finished.outcome, RunFinishedSuccessOutcome)
    assert finished.outcome.pending_tool_call_ids == ["tc3"]


@pytest.mark.parametrize("resumed_tools", [(), (SEND_FILE_CONTENTS,)], ids=["send-file-dropped", "contents-only"])
async def test_a_resumed_run_whose_request_no_longer_offers_file_ids_uploads_nothing_new(
        monkeypatch, make_input, workdir, resumed_tools):
    # The deferred call replays against the saved schema, but a new upload follows the current request:
    # with a fresh openbotRun and send_file dropped or contents only, nothing more is uploaded.
    (workdir / "other.md").write_text("other")
    events, seen, fake = await resume_after_path_deferral(
        monkeypatch, make_input, workdir, resumed_props={"openbotRun": "signed.run-2"}, resumed_tools=resumed_tools,
        later_calls=[("tc2", {"name": "other.md", "path": "other.md"})])

    assert seen["replay"] == [("allow", None), (False, "Sent report.md.")], events[-1]
    [(decision, reason)] = seen["later"]
    assert decision == "deny" and "takes no path" in reason and "Nothing was sent" in reason
    assert len(fake.uploads) == 1
    assert tool_events(events, "tc2") == []


HOST_SEND_FILE = {"name": "send_file", "description": "The host's own: sends a file it reads by path.",
                  "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}


async def test_a_hosts_own_send_file_by_path_is_left_alone_on_resume(monkeypatch, make_input, workdir):
    # A host that defines send_file(path) itself, with no OpenBot configured: after its deferred
    # call replays, its next call by path is the host's as usual, never refused.
    import claude_agent_sdk
    seen = {}
    monkeypatch.setattr(adapter_module, "SessionWorker",
                        resuming_cli(seen, ("tc1", {"path": "a.md"}), [("tc2", {"path": "b.md"})]))
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda *args, **kwargs: object())
    monkeypatch.setattr(claude_agent_sdk, "get_session_messages", lambda *args, **kwargs: [])
    adapter = ClaudeAgentAdapter("t", options={"cwd": str(workdir)})
    seen["servers"] = capture_servers(adapter)
    user = {"id": "u", "role": "user", "content": "Send a.md"}
    try:
        first = [e async for e in adapter.run(make_input(messages=[user], tools=[HOST_SEND_FILE]))]
        assert first[-1].type == EventType.RUN_FINISHED
        assert streamed_args(first) == {"path": "a.md"}
        call = {"id": "tc1", "type": "function", "function": {"name": "send_file", "arguments": '{"path": "a.md"}'}}
        second = [e async for e in adapter.run(make_input(run_id="run-2", messages=[
            user, {"id": "a", "role": "assistant", "toolCalls": [call]},
            {"id": "r", "role": "tool", "toolCallId": "tc1", "content": "Sent a.md."}], tools=[HOST_SEND_FILE]))]
    finally:
        await adapter.shutdown()
    assert seen["replay"] == [("allow", None), (False, "Sent a.md.")], second[-1]
    assert seen["later"] == [("defer", None)]
    assert streamed_args(second) == {"path": "b.md"}


@pytest.mark.parametrize("target, expected", [("stale", set()), ("", set()), ("a", {"a"}), (None, {"a", "b"})])
async def test_interrupt_targets_only_the_requested_threads(target, expected):
    from unittest.mock import AsyncMock, Mock

    adapter = openbot_adapter()
    workers = {tid: Mock(interrupt=AsyncMock()) for tid in ("a", "b")}
    senders = {tid: Mock() for tid in workers}
    adapter._workers.update({tid: {"worker": worker} for tid, worker in workers.items()})
    adapter._file_senders.update(senders)

    await adapter.interrupt(target)

    for tid, worker in workers.items():
        assert worker.interrupt.await_count == int(tid in expected)
        assert senders[tid].close.call_count == int(tid in expected)


@pytest.mark.parametrize("thread", ["thread-1", None], ids=["its-thread", "every-thread"])
async def test_interrupting_a_run_stops_its_pending_upload(monkeypatch, make_input, workdir, thread):
    # adapter.interrupt() with the reader still attached, while the stream awaits the upload:
    # the upload is cancelled, and the call never reaches the client with a fileId.
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot(hang=True)
    seen = {}
    monkeypatch.setattr(adapter_module, "SessionWorker",
                        fake_cli([("tc1", {"name": "report.md", "path": "report.md"}, True)], seen))
    adapter = openbot_adapter(options={"cwd": str(workdir)})
    assert adapter._openbot is not None
    adapter._openbot = dataclasses.replace(adapter._openbot, transport=StrictTransport(fake))
    inp = run_input(make_input, SEND_FILE_UPLOADS)
    inp = inp.model_copy(update={"messages": make_input(messages=[{"id": "u", "role": "user", "content": "Send"}]).messages})
    events = []

    async def read():
        async for event in adapter.run(inp):
            events.append(event)

    reading = asyncio.ensure_future(read())
    try:
        for _ in range(200):
            if fake.requests:
                break
            await asyncio.sleep(0.005)
        assert fake.requests, "the upload never started"
        await adapter.interrupt(thread)
        await asyncio.wait_for(reading, 5)
    finally:
        reading.cancel()
        await adapter.shutdown()
    assert seen.get("interrupted") is True
    assert fake.cancelled and fake.uploads == []
    assert tool_events(events, "tc1") == []
    [(decision, reason)] = seen["decisions"]
    assert decision == "deny" and "interrupted" in reason and reason.endswith("Nothing was sent.")


# ── the other stream order: content_block_stop before the AssistantMessage ──

def stop_first_stream(tool_use_id, raw_json, block_input):
    """A send_file call streamed with its content_block_stop before the whole AssistantMessage."""
    return aiter([
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": tool_use_id, "name": SEND}}),
        stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": raw_json[:5]}}),
        stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": raw_json[5:]}}),
        stream_event({"type": "content_block_stop"}),
        AssistantMessage(content=[ToolUseBlock(id=tool_use_id, name=SEND, input=block_input)], model="claude"),
        stream_event({"type": "message_delta", "delta": {"stop_reason": "tool_use"}}),
        stream_event({"type": "message_stop"}),
    ])


@pytest.mark.parametrize("path, sent", [("report.md", True), ("../outside.md", False)])
async def test_a_call_decided_at_its_content_block_stop_is_shown_and_uploaded_once(workdir, make_input, path, sent):
    (workdir / "report.md").write_text("# Report")
    (workdir.parent / "outside.md").write_text("not yours")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    model_args = {"name": "report.md", "path": path}
    adapter = ClaudeAgentAdapter("t")

    events = [e async for e in adapter._stream_claude_sdk(
        asking_hooks(sender, stop_first_stream("tc1", json.dumps(model_args), model_args)), "th", "r", make_input(), {"send_file"},
        file_sender=sender)]

    blocks = [b for b in assistant_content_blocks(events) if b["type"] == "tool_use"]
    if sent:
        assert len(fake.uploads) == 1
        assert [e.type for e in tool_events(events, "tc1")] == [
            EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]
        assert streamed_args(events) == {"fileId": file_id(1)}
        assert [b["input"] for b in blocks] == [{"fileId": file_id(1)}]
        assert await refusal_of(sender, "tc1") is None
    else:
        assert fake.uploads == []
        assert tool_events(events, "tc1") == [] and blocks == []
        assert "outside the working directory" in await refusal_of(sender, "tc1")
    assert path not in json.dumps([e.model_dump() for e in events], default=str)


async def test_streamed_arguments_that_are_not_json_are_refused_saying_so(workdir, make_input):
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    adapter = ClaudeAgentAdapter("t")

    events = [e async for e in adapter._stream_claude_sdk(
        asking_hooks(sender, stop_first_stream("tc1", '{"path": "report.md",, }', {})), "th", "r", make_input(), {"send_file"},
        file_sender=sender)]

    assert "not valid JSON" in await refusal_of(sender, "tc1")
    assert fake.uploads == []
    assert tool_events(events, "tc1") == []


# ── round 3, Z1: openbot_files.py fixes (names, save_as, upload headers and failures, settings) ──

@pytest.mark.parametrize("blank", ["  ", "\t", " \n "])
async def test_a_blank_file_id_beside_a_path_counts_as_absent_as_openbot_trims_it(workdir, blank):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "report.md", "fileId": blank}) == {"fileId": file_id(1)}
    assert len(fake.uploads) == 1


async def test_blank_content_beside_a_path_is_still_contents(workdir):
    # OpenBot counts content " " as contents, so the call gives both.
    (workdir / "report.md").write_text("# Report")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "report.md", "content": " "}) is None
    assert "not both" in await refusal_of(sender, "tc1")


# OpenBot's UNSHOWABLE marks (server/src/auth/embed/text.ts), which showableFileName strips.
_FORMAT_CONTROLS = ["\u061c", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e",
                    "\u2066", "\u2067", "\u2068", "\u2069"]


@pytest.mark.parametrize("control", _FORMAT_CONTROLS, ids=lambda ch: f"U+{ord(ch):04X}")
def test_reordering_marks_are_stripped_from_upload_and_saved_names(control):
    assert upload_name(f"{control}evil{control}.txt{control}", "x") == "evil.txt"
    assert _safe_name(f"{control}evil{control}.txt") == "evil.txt"
    assert upload_name(control, "data.bin") == "data.bin"
    assert _safe_name(control) == ""


@pytest.mark.parametrize("name", ["family-\U0001f468\u200d\U0001f469\u200d\U0001f467.png",
                                  "rainbow-\U0001f3f3\ufe0f\u200d\U0001f308.txt", "soft\u00adhyphen.md",
                                  "zero\u200bwidth.md", "joined\u200cnot.md"])
async def test_other_format_characters_such_as_an_emoji_joiner_are_kept(workdir, name):
    # Not marks that reorder text: OpenBot keeps them, and ZWJ emoji are made of U+200D.
    assert upload_name(name, "x") == name
    assert _safe_name(name) == name
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot({"att-1": (name, b"data")})
    await FileSender(workdir, connection(fake), RUN).prepare("tc1", {"path": "a.txt", "name": name})
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == name
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved.name == name


async def test_a_served_name_with_a_bidi_override_is_saved_without_it(workdir):
    fake = FakeOpenBot({"att-1": ("\u202etxt.exe", b"data")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved.name == "txt.exe"


async def test_an_upload_name_with_bidi_controls_is_sent_without_them(workdir):
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot()
    await FileSender(workdir, connection(fake), RUN).prepare("tc1", {"path": "a.txt", "name": "\u2067re\u202eport.md"})
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == "report.md"


@pytest.mark.parametrize("save_as, saved_as", [
    (" notes.txt", "notes.txt"),
    ("notes.txt\n", "notes.txt"),
    ("\tdocs/notes.txt  ", "docs/notes.txt"),
    ("\u202enotes.txt", "notes.txt"),
    ("no\x00tes.txt", "notes.txt"),
])
async def test_save_as_is_saved_without_padding_or_control_characters(workdir, save_as, saved_as):
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1", save_as)
    assert saved == workdir.resolve() / saved_as
    assert saved.read_bytes() == b"hi"


def test_a_long_extension_never_cuts_the_name_down_to_the_extension():
    name = "\u00e9." + "x" * 253  # the stem's one character (2 bytes) does not fit beside the extension
    fitted = upload_name(name, "y")
    assert not fitted.startswith(".") and fitted.startswith("\u00e9")
    assert len(fitted.encode()) <= MAX_NAME_BYTES
    numbered = openbot_files._numbered("\u00e9." + "x" * 250, 2)
    assert numbered.startswith("\u00e9") and numbered.endswith(" (2)")
    assert len(numbered.encode()) <= MAX_NAME_BYTES


def test_cutting_names_still_keeps_stem_and_extension_when_both_fit():
    assert openbot_files._numbered("report.pdf", 3) == "report (3).pdf"
    cut = openbot_files._numbered("r" * 300 + ".pdf", 2)
    assert cut.endswith(" (2).pdf") and len(cut.encode()) == MAX_NAME_BYTES
    assert openbot_files._numbered(".bashrc", 2) == ".bashrc (2)"


@pytest.mark.parametrize("declared", ["\u00b2", "\u0663", "12\u00b2"])
async def test_a_content_length_of_non_ascii_digits_is_read_as_no_length(workdir, declared):
    response = httpx.Response(200, headers=[(b"content-length", declared.encode("utf-8"))])
    assert openbot_files._declared_length(response) is None

    async def serve(request):
        return httpx.Response(200, content=streamed(b"hello"),
                              headers=[(b"content-length", declared.encode("utf-8")),
                                       (b"content-disposition", b'attachment; filename="a.txt"')])

    saved, size = await download_attachment(connection(serve), RUN, workdir, "att-1")
    assert size == 5 and saved.read_bytes() == b"hello"


# An empty string is an argument given, as OpenBot reads it ({"fileId": X, "bogus": ""} is refused there);
# only null counts as absent.
@pytest.mark.parametrize("extra", [{"caption": "Q3"}, {"caption": "Q3", "mimeType": "text/plain"},
                                   {"caption": ""}, {"caption": "", "mimeType": None}])
async def test_other_arguments_beside_a_path_are_refused_naming_them_not_dropped(workdir, caplog, extra):
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    with caplog.at_level(logging.INFO, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"path": "a.txt", **extra}) is None
    reason = await refusal_of(sender, "tc1")
    for key, value in extra.items():
        assert (f"`{key}`" in reason and key in caplog.text) is (value is not None)
    assert reason.endswith("Nothing was sent.") and fake.uploads == []


@pytest.mark.parametrize("args", [
    {"path": "a.txt", "encoding": "base64"},
    {"path": "a.txt", "encoding": "text", "name": "b.txt"},
    {"path": "a.txt", "caption": None},
])
async def test_encoding_and_empty_extras_beside_a_path_still_send(workdir, args):
    (workdir / "a.txt").write_text("hi")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", args) == {"fileId": file_id(1)}


def test_the_tool_url_fallback_warning_shows_no_password_or_query(monkeypatch, caplog):
    monkeypatch.setenv("OPENBOT_TOOL_URL", "https://bot:hunter2@host.example/somewhere/else?sig=s3cret")
    # The base URL refuses credentials, after the warning.
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"), pytest.raises(ValueError):
        OpenBotConnection.from_settings(None, TOKEN)
    assert "OPENBOT_TOOL_URL" in caplog.text and "host.example/api/agent-tools/files" in caplog.text
    assert "hunter2" not in caplog.text and "s3cret" not in caplog.text


@pytest.mark.parametrize("env", [None, {"OTHER": "kept"}, {"OPENBOT_AGENT_TOKEN": "set by hand"}])
def test_the_callback_token_is_not_passed_on_to_the_claude_cli(monkeypatch, make_input, env):
    # The SDK copies this process's environment into the CLI, whose tools (Bash) the model drives.
    monkeypatch.setenv("OPENBOT_URL", "https://openbot.test")
    monkeypatch.setenv("OPENBOT_AGENT_TOKEN", TOKEN)
    adapter = ClaudeAgentAdapter(name="t", options={"env": dict(env)} if env else None)
    options = adapter.build_options(run_input(make_input, SEND_FILE_UPLOADS))
    assert options.env["OPENBOT_AGENT_TOKEN"] == ""
    assert {key: value for key, value in options.env.items() if key != "OPENBOT_AGENT_TOKEN"} == {
        key: value for key, value in (env or {}).items() if key != "OPENBOT_AGENT_TOKEN"}
    assert adapter._openbot is not None and adapter._openbot.token == TOKEN


def test_without_openbot_the_cli_environment_is_left_alone(make_input):
    adapter = ClaudeAgentAdapter(name="t", options={"env": {"OTHER": "kept"}})
    assert adapter.build_options(make_input()).env == {"OTHER": "kept"}


@pytest.mark.parametrize("tool_url", ["https://host.example/openbot/api/agent-tools/callx",
                                      "https://host.example/somewhere/else"])
def test_a_tool_call_url_not_ending_in_the_call_route_warns_naming_the_base(monkeypatch, caplog, tool_url):
    monkeypatch.setenv("OPENBOT_TOOL_URL", tool_url)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        conn = OpenBotConnection.from_settings(None, TOKEN)
    assert conn is not None and conn.url == "https://host.example"
    assert "OPENBOT_TOOL_URL" in caplog.text and "https://host.example/api/agent-tools/files" in caplog.text
    assert "OPENBOT_URL" in caplog.text


@pytest.mark.parametrize("tool_url", ["https://openbot.example/api/agent-tools/call", "https://openbot.example",
                                      "https://openbot.example/"])
def test_a_matching_or_bare_tool_call_url_does_not_warn(monkeypatch, caplog, tool_url):
    monkeypatch.setenv("OPENBOT_TOOL_URL", tool_url)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        conn = OpenBotConnection.from_settings(None, TOKEN)
    assert conn is not None and conn.url == "https://openbot.example"
    assert caplog.text == ""


async def test_a_pool_timeout_is_not_called_a_connect_timeout(workdir):
    (workdir / "a.txt").write_text("hi")

    async def times_out(request):
        raise httpx.PoolTimeout("pool timed out")

    sender = FileSender(workdir, connection(times_out), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "no connection to OpenBot came free in time (pool timed out)" in reason
    assert "could not be reached" not in reason


@pytest.mark.parametrize("name", ["script.py", "report.pdf", "chart.png", "page.html", "data.qqq", "noext", "a.ts"])
async def test_no_content_type_is_guessed_from_the_host(workdir, name):
    # The host's mimetypes table differs between machines; OpenBot reads the name and the bytes.
    (workdir / name).write_bytes(b"x")
    fake = FakeOpenBot()
    await FileSender(workdir, connection(fake), RUN).prepare("tc1", {"path": name})
    assert fake.uploads[0][0]["content-type"] == CONTRACT["upload"]["contentTypeClaimsNothing"]


def _big(workdir, size):
    path = workdir / "big.bin"
    with open(path, "wb") as out:
        out.truncate(size)
    return path


@pytest.mark.parametrize("error", [httpx.ReadError(""), httpx.WriteError("broken pipe"),
                                   httpx.RemoteProtocolError("peer closed")])
async def test_a_large_upload_dropped_before_an_answer_names_an_unread_refusal_without_blaming_its_size(
        workdir, error):
    size = openbot_files._EARLY_REFUSAL_BYTES
    _big(workdir, size)

    async def refuses_early(request):
        raise error  # OpenBot answered unread and closed while the body was still being written

    sender = FileSender(workdir, connection(refuses_early), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "OpenBot ended the upload before answering" in reason
    assert "could not prove this agent's callback token or run" in reason and "size limit" not in reason
    assert f"({str(error) or type(error).__name__})" in reason and reason.endswith("Nothing was sent.")


async def test_a_small_upload_dropped_before_an_answer_keeps_the_plain_message(workdir):
    _big(workdir, openbot_files._EARLY_REFUSAL_BYTES - 1)

    async def drops(request):
        raise httpx.ReadError("reset")

    sender = FileSender(workdir, connection(drops), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "ended while the file was being sent, before OpenBot answered (reset)" in reason
    assert "size limit" not in reason


async def test_a_large_upload_dropped_after_the_whole_file_was_sent_is_not_blamed_on_its_size(workdir):
    _big(workdir, openbot_files._EARLY_REFUSAL_BYTES)

    async def reads_then_drops(request):
        await request.aread()
        raise httpx.ReadError("reset")

    sender = FileSender(workdir, connection(reads_then_drops), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "after the whole file was sent" in reason and "size limit" not in reason


@pytest.mark.parametrize("save_as", [None, "kept.txt"], ids=["numbered", "save_as"])
async def test_a_download_cancelled_during_its_final_rename_keeps_the_saved_file_and_says_so(
        monkeypatch, workdir, caplog, save_as):
    entered, gate = threading.Event(), threading.Event()
    real_place = openbot_files._place
    removed_dirs = []
    real_remove_dirs = openbot_files._remove_dirs
    monkeypatch.setattr(openbot_files, "_remove_dirs", lambda made: (removed_dirs.append(list(made)),
                                                                     real_remove_dirs(made))[1])

    def slow_place(*args):
        entered.set()
        gate.wait(5)
        return real_place(*args)

    monkeypatch.setattr(openbot_files, "_place", slow_place)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", save_as))
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        try:
            await _until(entered.is_set)
            downloading.cancel()
            await asyncio.sleep(0.05)
        finally:
            gate.set()
        with pytest.raises(asyncio.CancelledError):
            await downloading
    kept = workdir / (save_as or "attachments/a.txt")
    assert kept.read_bytes() == b"new"
    assert "cancelled once saved" in caplog.text and str(kept.name) in caplog.text
    assert not any(path.name.startswith(".download-") for path in workdir.rglob("*"))
    assert removed_dirs == []  # nothing that holds the saved file is undone


async def test_a_download_whose_final_rename_fails_after_a_cancel_still_cleans_up(monkeypatch, workdir):
    entered, gate = threading.Event(), threading.Event()

    def failing_place(*args):
        entered.set()
        gate.wait(5)
        raise PermissionError("rename refused")

    monkeypatch.setattr(openbot_files, "_place", failing_place)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", "new/dir/x.txt"))
    try:
        await _until(entered.is_set)
        downloading.cancel()
        await asyncio.sleep(0.05)
    finally:
        gate.set()
    with pytest.raises(asyncio.CancelledError):
        await downloading
    assert _files_under(workdir) == []


# ── round 3, Z2: adapter.py (refusals without an upload handler, held calls, hook ids) ──

@pytest.mark.parametrize("empty", [None, ""], ids=["null", "empty"])
async def test_a_resumed_run_that_cannot_upload_takes_an_empty_path_as_none(monkeypatch, make_input, workdir, empty):
    later = {"name": "notes.md", "content": "# Notes", "path": empty}
    events, seen, fake = await resume_after_path_deferral(
        monkeypatch, make_input, workdir, resumed_props={}, later_calls=[("tc2", later)])

    # As in a run that can upload: the empty path is dropped and the call goes ahead.
    assert seen["later"] == [("defer", None)]
    assert streamed_args(tool_events(events, "tc2")) == {"name": "notes.md", "content": "# Notes"}
    assert len(fake.uploads) == 1


def unstopped_stream(tool_use_id, block_input, *, message_stop):
    """A send_file call whose content_block_stop never comes, after the whole AssistantMessage."""
    raw = json.dumps(block_input)
    return aiter([
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": tool_use_id, "name": SEND}}),
        stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": raw}}),
        AssistantMessage(content=[ToolUseBlock(id=tool_use_id, name=SEND, input=block_input)], model="claude"),
        *([stream_event({"type": "message_delta", "delta": {"stop_reason": "tool_use"}}),
           stream_event({"type": "message_stop"})] if message_stop else []),
    ])


@pytest.mark.parametrize("message_stop", [True, False], ids=["message-stop", "stream-ends"])
@pytest.mark.parametrize("path, sent", [("report.md", True), ("../outside.md", False)])
async def test_a_held_call_whose_block_never_stops_is_shown_once_decided(workdir, make_input, message_stop, path, sent):
    (workdir / "report.md").write_text("# Report")
    (workdir.parent / "outside.md").write_text("not yours")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    model_args = {"name": "report.md", "path": path}

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, unstopped_stream("tc1", model_args, message_stop=message_stop)), "th", "r", make_input(), {"send_file"},
        file_sender=sender)]

    shown = tool_events(events, "tc1")
    if sent:
        assert [e.type for e in shown] == [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]
        assert isinstance(shown[0], ToolCallStartEvent) and shown[0].parent_message_id == "m1"
        assert streamed_args(shown) == {"fileId": file_id(1)}
        calls, _ = snapshot_calls(events)
        assert [json.loads(call.function.arguments) for call in calls] == [{"fileId": file_id(1)}]
    else:
        assert shown == []
    assert len(fake.uploads) == (1 if sent else 0)
    assert path not in json.dumps([e.model_dump() for e in events], default=str)


@pytest.mark.parametrize("order", ["message-first", "stop-first"])
async def test_a_held_call_keeps_the_message_it_belongs_to(workdir, make_input, order):
    (workdir / "report.md").write_text("# Report")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    model_args = {"name": "report.md", "path": "report.md"}
    block = AssistantMessage(content=[ToolUseBlock(id="tc1", name=SEND, input=model_args)], model="claude")
    stop = stream_event({"type": "content_block_stop"})
    stream = [
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": "tc1", "name": SEND}}),
        stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": json.dumps(model_args)}}),
        *([block, stop] if order == "message-first" else [stop, block]),
        stream_event({"type": "message_stop"}),
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    [start] = [e for e in tool_events(events, "tc1") if isinstance(e, ToolCallStartEvent)]
    assert start.parent_message_id == "m1"


def hook_input_without_id(tool_input):
    return {"hook_event_name": "PreToolUse", "tool_name": SEND, "tool_input": tool_input, "session_id": "native"}


async def test_a_hook_call_without_a_tool_use_id_never_lets_a_path_through(workdir, caplog):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.adapter"):
        refused = await ClaudeAgentAdapter._send_file_refusal(
            sender, None, hook_input_without_id({"path": "report.md"}))

    output = refused["hookSpecificOutput"] if refused else {}
    assert output.get("permissionDecision") == "deny"
    assert "Nothing was sent" in output["permissionDecisionReason"]
    assert any("tool_use_id" in record.getMessage() for record in caplog.records)
    # A call without a path has nothing to upload: it goes ahead.
    for no_path in ({"name": "n.md", "content": "x"}, {"name": "n.md", "content": "x", "path": None}):
        assert await ClaudeAgentAdapter._send_file_refusal(sender, None, hook_input_without_id(no_path)) is None
    # With hooks of the host's, the stream waits for this hook's decision on every call, so none may go unmatched.
    sender.host_hooks_first = True
    refused = await ClaudeAgentAdapter._send_file_refusal(sender, None, hook_input_without_id({"content": "x"}))
    assert refused is not None and refused["hookSpecificOutput"]["permissionDecision"] == "deny"


async def test_a_hook_call_takes_the_tool_use_id_it_was_given_beside_its_input(workdir):
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "missing.md"}) is None

    refused = await ClaudeAgentAdapter._send_file_refusal(
        sender, None, hook_input_without_id({"path": "missing.md"}), tool_use_id="tc1")

    assert refused is not None
    assert refused["hookSpecificOutput"]["permissionDecisionReason"] == await refusal_of(sender, "tc1")


async def test_a_send_file_the_client_saw_start_is_ended_before_the_run_error(monkeypatch, make_input, workdir):
    class Worker:
        def __init__(self, thread, options): pass
        async def start(self): pass
        async def stop(self, timeout=None): pass
        def is_alive(self): return True
        async def abandon_inflight(self, timeout): return True

        async def query(self, prompt, session_id):
            yield SystemMessage(subtype="init", data={"session_id": "native"})
            yield stream_event({"type": "message_start", "message": {"id": "m1"}})
            yield stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": "tc1", "name": SEND}})
            raise RuntimeError("the CLI went away")

    monkeypatch.setattr(adapter_module, "SessionWorker", Worker)
    adapter = ClaudeAgentAdapter("t", options={"cwd": str(workdir)})
    inp = make_input(messages=[{"id": "u", "role": "user", "content": "Send it"}], tools=[SEND_FILE_CONTENTS])
    try:
        events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()

    types = [(e.type, getattr(e, "tool_call_id", None)) for e in events]
    assert types.count((EventType.TOOL_CALL_START, "tc1")) == 1
    assert types.count((EventType.TOOL_CALL_END, "tc1")) == 1
    assert types.index((EventType.TOOL_CALL_END, "tc1")) < types.index((EventType.RUN_ERROR, None))


# ── V4a: held send_file calls by id, the offered definition, the refuser's reason ──

def child_event(event, parent):
    """A stream event of a subagent's run, as the CLI tags it with its Task call."""
    return dataclasses.replace(stream_event(event), parent_tool_use_id=parent)


def tool_start(tool_use_id, name, parent=None):
    return child_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": tool_use_id, "name": name}},
                       parent)


def json_delta(partial, parent=None):
    return child_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": partial}},
                       parent)


def block_stop(parent=None):
    return child_event({"type": "content_block_stop"}, parent)


@pytest.mark.parametrize("decided", ["before", "between", "after"],
                         ids=["message-before", "message-between", "message-after"])
@pytest.mark.parametrize("path, sent", [("report.md", True), ("../outside.md", False)])
async def test_a_held_send_file_survives_a_subagent_tool_call_starting_inside_it(workdir, make_input, decided, path, sent):
    (workdir / "report.md").write_text("# Report")
    (workdir.parent / "outside.md").write_text("not yours")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    model_args = {"name": "report.md", "path": path}
    raw = json.dumps(model_args)
    whole = AssistantMessage(content=[ToolUseBlock(id="tc1", name=SEND, input=model_args)], model="claude")
    stream = [
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        tool_start("tc1", SEND),
        json_delta(raw[:7]),
        *([whole] if decided == "before" else []),
        # A parallel Task subagent's tool call starts before send_file's block stops.
        tool_start("child1", "Read", parent="task1"),
        json_delta('{"file_path"', parent="task1"),
        *([whole] if decided == "between" else []),
        json_delta(raw[7:]),
        json_delta(': "x"}', parent="task1"),
        block_stop(),
        *([whole] if decided == "after" else []),
        block_stop(parent="task1"),
        stream_event({"type": "message_stop"}),
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    shown = tool_events(events, "tc1")
    if sent:
        assert [e.type for e in shown] == [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]
        assert isinstance(shown[0], ToolCallStartEvent) and shown[0].parent_message_id == "m1"
        assert streamed_args(shown) == {"fileId": file_id(1)}
        calls, _ = snapshot_calls(events)
        assert [json.loads(c.function.arguments) for c in calls if c.id == "tc1"] == [{"fileId": file_id(1)}]
    else:
        assert shown == []
    assert len(fake.uploads) == (1 if sent else 0)
    # The subagent's call keeps its own arguments.
    child = tool_events(events, "child1")
    assert [e.type for e in child] == [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_ARGS,
                                       EventType.TOOL_CALL_END]
    assert streamed_args(child) == {"file_path": "x"}
    assert path not in json.dumps([e.model_dump() for e in events], default=str)


async def test_a_set_aside_send_file_is_shown_as_soon_as_its_whole_message_decides_it(workdir, make_input):
    (workdir / "report.md").write_text("# Report")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    model_args = {"name": "report.md", "path": "report.md"}
    stream = [
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        tool_start("tc1", SEND),
        json_delta(json.dumps(model_args)),
        tool_start("child1", "Read", parent="task1"),
        AssistantMessage(content=[ToolUseBlock(id="tc1", name=SEND, input=model_args)], model="claude"),
        json_delta('{"file_path": "x"}', parent="task1"),
        block_stop(parent="task1"),
        # send_file's own block_stop never comes.
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    kinds = [(e.type, getattr(e, "tool_call_id", None)) for e in events]
    assert kinds.index((EventType.TOOL_CALL_START, "tc1")) < kinds.index((EventType.TOOL_CALL_END, "child1"))
    assert kinds.count((EventType.TOOL_CALL_START, "tc1")) == 1
    assert streamed_args(tool_events(events, "child1")) == {"file_path": "x"}


async def test_parallel_subagents_each_send_their_own_file_by_path(workdir, make_input):
    (workdir / "a.md").write_text("A")
    (workdir / "b.md").write_text("B")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    a, b = json.dumps({"path": "a.md"}), json.dumps({"path": "b.md"})
    stream = [
        child_event({"type": "message_start", "message": {"id": "ma"}}, "task1"),
        tool_start("sa", SEND, parent="task1"),
        json_delta(a[:5], parent="task1"),
        tool_start("sb", SEND, parent="task2"),
        json_delta(b[:5], parent="task2"),
        json_delta(a[5:], parent="task1"),
        json_delta(b[5:], parent="task2"),
        block_stop(parent="task1"),
        block_stop(parent="task2"),
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    assert sorted(body for _, body in fake.uploads) == [b"A", b"B"]
    sa, sb = streamed_args(tool_events(events, "sa")), streamed_args(tool_events(events, "sb"))
    assert {sa["fileId"], sb["fileId"]} == {file_id(1), file_id(2)}
    for call_id in ("sa", "sb"):
        assert [e.type for e in tool_events(events, call_id)] == [
            EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]


@pytest.mark.parametrize("set_aside", [False, True], ids=["current", "set-aside"])
async def test_a_held_send_file_never_decided_is_logged_when_the_stream_ends(workdir, make_input, caplog, set_aside):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    stream = [
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        tool_start("tc1", SEND),
        json_delta('{"path": "rep'),
        *([tool_start("child1", "Read", parent="task1")] if set_aside else []),
    ]

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.adapter"):
        events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
            asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    assert tool_events(events, "tc1") == []
    assert fake.uploads == []
    [record] = [r for r in caplog.records if "tc1" in r.getMessage()]
    assert record.levelno == logging.WARNING
    assert "neither sent nor shown" in record.getMessage()


def _converter_refusing(monkeypatch, refuse):
    convert = adapter_module.convert_agui_tool_to_claude_sdk

    def converting(tool_def, *args, **kwargs):
        if refuse(tool_def):
            raise ValueError("the converter refuses this definition")
        return convert(tool_def, *args, **kwargs)

    monkeypatch.setattr(adapter_module, "convert_agui_tool_to_claude_sdk", converting)


def _parameters(tool_def):
    return (tool_def.get("parameters") if isinstance(tool_def, dict) else getattr(tool_def, "parameters", None)) or {}


async def test_send_file_that_cannot_be_offered_with_a_path_is_offered_unchanged(monkeypatch, make_input, caplog):
    _converter_refusing(monkeypatch, lambda tool_def: "path" in _parameters(tool_def).get("properties", {}))
    adapter = openbot_adapter()
    inp = run_input(make_input, SEND_FILE_UPLOADS)

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.adapter"):
        options = adapter.build_options(inp)

    tools = await _tools_of(options)
    assert tools["send_file"].inputSchema == SEND_FILE_UPLOADS["parameters"]
    assert tools["send_file"].description == SEND_FILE_UPLOADS["description"]
    # No upload handler for a path Claude was never offered.
    assert adapter._file_sender(inp, options) is None
    [record] = [r for r in caplog.records if "path" in r.getMessage()]
    assert "send_file" in record.getMessage() and record.exc_info is not None


async def test_a_tool_that_fails_to_convert_is_logged_by_name(monkeypatch, make_input, caplog):
    _converter_refusing(monkeypatch, lambda tool_def: getattr(tool_def, "name", None) == "odd_tool")
    adapter = openbot_adapter()
    odd = {"name": "odd_tool", "description": "d", "parameters": {"type": "object", "properties": {}}}
    inp = run_input(make_input, odd, SEND_FILE_UPLOADS)

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.adapter"):
        options = adapter.build_options(inp)

    tools = await _tools_of(options)
    assert "odd_tool" not in tools and "path" in tools["send_file"].inputSchema["properties"]
    assert adapter._file_sender(inp, options) is not None
    [record] = [r for r in caplog.records if "odd_tool" in r.getMessage()]
    assert record.exc_info is not None


async def test_a_resumed_run_with_openbot_off_says_so_when_it_refuses_a_path(monkeypatch, make_input, workdir):
    (workdir / "other.md").write_text("other")
    _, seen, _ = await resume_after_path_deferral(
        monkeypatch, make_input, workdir, resumed_props={"openbotRun": "signed.run-2"}, configured_on_resume=False,
        later_calls=[("tc2", {"name": "other.md", "path": "other.md"})])

    [(decision, reason)] = seen["later"]
    assert decision == "deny"
    assert "OpenBot" in reason and "not configured" in reason
    assert "openbotRun" not in reason
    assert "contents" in reason and "Nothing was sent" in reason


@pytest.mark.parametrize("case, says, never", [
    ("not-configured", "not configured", "openbotRun"),
    ("no-run-assertion", "carries no forwardedProps.openbotRun", "not configured"),
    ("malformed-run-assertion", "forwardedProps.openbotRun contains", "not configured"),
    ("no-path-offered", "takes no path", "openbotRun"),
])
def test_the_path_refusers_reason_names_its_cause(make_input, case, says, never):
    adapter = ClaudeAgentAdapter(name="t") if case == "not-configured" else openbot_adapter()
    run = {"no-run-assertion": None, "malformed-run-assertion": "has spaces"}.get(case, RUN)
    reason = adapter._unsendable_path_reason(run_input(make_input, SEND_FILE_UPLOADS, run=run))
    assert says in reason and never not in reason
    assert reason.startswith("A file can't be sent by path in this run")
    assert reason.endswith("Leave out path and give the file's contents instead. Nothing was sent.")


# ── round 4, V4b: openbot_files.py (413s read to the end, schema patterns, names, cancels, errors) ──

READS_UP_TO = CONTRACT["upload"]["tooLargeForAny"]["readsUpToBytes"]


def test_the_most_openbot_reads_of_an_upload_is_the_contract_s():
    assert openbot_files.OPENBOT_READS_UP_TO_BYTES == READS_UP_TO


async def test_a_file_larger_than_any_openbot_takes_from_an_unproved_agent_names_the_unproved_cause(workdir):
    _big(workdir, openbot_files._EARLY_REFUSAL_BYTES)
    fake = FakeOpenBot(largest_file=1024, token="a token OpenBot does not know")
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert fake.drained == [] and fake.uploads == []
    assert "OpenBot ended the upload before answering (ReadError)" in reason
    assert "could not prove this agent's callback token or run" in reason
    assert "size limit for its kind" not in reason and "usually means" not in reason
    assert reason.endswith("Nothing was sent.")


async def test_a_file_past_what_openbot_reads_is_said_to_be_over_its_size_limit(workdir):
    _big(workdir, READS_UP_TO + 1)
    fake = FakeOpenBot(largest_file=1024)
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert fake.drained == []
    assert "OpenBot ended the upload before answering (ReadError)" in reason
    assert f"({READS_UP_TO + 1} bytes)" in reason and "over OpenBot's size limit" in reason
    assert "128 MB" in reason and "for its kind" not in reason


class _RecordingRe:
    """``re`` that records which patterns ``search``/``match``/``compile`` were asked to run."""

    def __init__(self):
        self.ran = []

    def __getattr__(self, name):
        import re as real_re
        attribute = getattr(real_re, name)
        if name in ("search", "match", "fullmatch", "compile"):
            def recorded(pattern, *args, **kwargs):
                self.ran.append(pattern)
                return attribute(pattern, *args, **kwargs)
            return recorded
        return attribute


@pytest.mark.parametrize("pattern", ["^[0-9a-f-]{36}$", "^([0-9a-f-]+)+z$", "("])
def test_a_file_id_pattern_is_never_run_and_leaves_send_file_unchanged(monkeypatch, pattern):
    # A client-supplied pattern could backtrack for minutes on the event loop (and is ECMA-262, not `re`).
    recording = _RecordingRe()
    monkeypatch.setattr(openbot_files, "re", recording)
    assert offers_file_id({"name": "send_file", "parameters": {
        "type": "object", "properties": {"fileId": {"type": "string", "pattern": pattern}}}}) is False
    assert pattern not in recording.ran


@pytest.mark.parametrize("name", [123, 1.5, True, {"a": 1}, ["a.txt"]], ids=repr)
async def test_a_name_that_is_not_a_string_beside_path_is_refused(workdir, name):
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt", "name": name}) is None
    assert await refusal_of(sender, "tc1") == "`name` must be a string. Nothing was sent."
    assert fake.uploads == []


@pytest.mark.parametrize("name", [None, ""], ids=["null", "empty"])
async def test_an_empty_or_null_name_beside_path_is_no_name(workdir, name):
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot()
    assert await FileSender(workdir, connection(fake), RUN).prepare(
        "tc1", {"path": "a.txt", "name": name}) == {"fileId": file_id(1)}
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == "a.txt"


async def test_a_given_name_left_empty_once_cleaned_is_logged(workdir, caplog):
    (workdir / "a.txt").write_text("hi")
    fake = FakeOpenBot()
    with caplog.at_level(logging.INFO, logger="ag_ui_claude_sdk.openbot_files"):
        await FileSender(workdir, connection(fake), RUN).prepare("tc1", {"path": "a.txt", "name": "\u202e/"})
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == "a.txt"
    assert "has no usable characters" in caplog.text and "a.txt" in caplog.text


async def test_a_second_cancel_during_the_final_rename_still_waits_for_it(monkeypatch, workdir, caplog):
    entered, gate = threading.Event(), threading.Event()
    real_place = openbot_files._place
    placed = []

    def slow_place(*args):
        entered.set()
        gate.wait(5)
        try:
            placed.append(real_place(*args))
        except BaseException as error:
            placed.append(error)
            raise
        return placed[-1]

    monkeypatch.setattr(openbot_files, "_place", slow_place)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1"))
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        try:
            await _until(entered.is_set)
            downloading.cancel()
            await asyncio.sleep(0.05)
            downloading.cancel()  # a second cancel while the first waits for the rename
            await asyncio.sleep(0.05)
            assert not downloading.done()  # still waiting for the rename thread
        finally:
            gate.set()
        with pytest.raises(asyncio.CancelledError):
            await downloading
    assert placed == ["a.txt"]  # the rename ran with its directory still open
    assert (workdir / "attachments" / "a.txt").read_bytes() == b"new"
    assert "cancelled once saved" in caplog.text


async def test_a_second_cancel_while_directories_are_made_still_undoes_them(monkeypatch, workdir):
    entered, gate = threading.Event(), threading.Event()
    real_make = openbot_files._make_dir_inside
    closed = []
    real_undo = openbot_files._undo_dir

    def slow_make(*args):
        entered.set()
        gate.wait(5)
        return real_make(*args)

    monkeypatch.setattr(openbot_files, "_make_dir_inside", slow_make)
    monkeypatch.setattr(openbot_files, "_undo_dir", lambda opened: (closed.append(opened[0]), real_undo(opened))[1])
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", "new/dir/x.txt"))
    try:
        await _until(entered.is_set)
        downloading.cancel()
        await asyncio.sleep(0.05)
        downloading.cancel()
        await asyncio.sleep(0.05)
    finally:
        gate.set()
    with pytest.raises(asyncio.CancelledError):
        await downloading
    assert len(closed) == 1  # the directory descriptor was closed, not leaked
    assert _files_under(workdir) == []


async def test_a_second_cancel_while_a_failed_download_cleans_up_still_removes_its_temp_file(monkeypatch, workdir):
    entered, gate = threading.Event(), threading.Event()
    real_unlink = openbot_files._unlink

    def slow_unlink(*args):
        entered.set()
        gate.wait(5)
        return real_unlink(*args)

    monkeypatch.setattr(openbot_files, "_unlink", slow_unlink)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    monkeypatch.setattr(openbot_files, "_place", lambda *args: (_ for _ in ()).throw(PermissionError("refused")))
    downloading = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1", "new/x.txt"))
    try:
        await _until(entered.is_set)
        downloading.cancel()
        await asyncio.sleep(0.05)
        downloading.cancel()
        await asyncio.sleep(0.05)
    finally:
        gate.set()
    with pytest.raises((asyncio.CancelledError, PermissionError)):
        await downloading
    assert _files_under(workdir) == []


@pytest.mark.skipif(sys.platform != "darwin", reason="only macOS reads the working directory's spelling back")
def test_a_working_directory_that_cannot_be_opened_on_macos_is_logged(monkeypatch, workdir, caplog):
    real_open = os.open

    def refuse_root(path, flags, *args, **kwargs):
        if Path(path) == workdir.resolve():
            raise PermissionError(13, "Permission denied")
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(openbot_files.os, "open", refuse_root)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        assert openbot_files._workdir(workdir) == workdir.resolve()
    assert "Could not open the working directory" in caplog.text and "Permission denied" in caplog.text


def test_an_error_checking_a_hard_link_s_directory_is_not_called_outside(tmp_path):
    missing = tmp_path / "gone" / "a.txt"
    info = os.stat(tmp_path)
    with pytest.raises(OSError):
        openbot_files._linked_inside(missing, info, tmp_path)


async def test_an_error_checking_a_hard_link_reaches_the_model_as_that_error(monkeypatch, workdir):
    (workdir / "a.txt").write_text("hi")
    outside = workdir.parent / "elsewhere.txt"
    real_fstat, real_path_of_fd = os.fstat, openbot_files._path_of_fd
    # The kernel names the opened file by a link outside; directories keep their own path.
    monkeypatch.setattr(openbot_files, "_path_of_fd",
                        lambda fd: outside if stat.S_ISREG(real_fstat(fd).st_mode) else real_path_of_fd(fd))

    def two_links(fd):
        info = real_fstat(fd)
        return os.stat_result((info.st_mode, info.st_ino, info.st_dev, 2, *tuple(info)[4:10]))

    monkeypatch.setattr(openbot_files.os, "fstat", two_links)

    def broken(path, info, root):
        raise OSError(errno.EACCES, "Permission denied")

    monkeypatch.setattr(openbot_files, "_linked_inside", broken)
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "Permission denied" in reason and "outside the working directory" not in reason


@pytest.mark.parametrize("status, phrase", [(502, "Bad Gateway"), (504, "Gateway Timeout")])
async def test_a_proxy_s_html_error_page_is_not_shown_and_may_be_retried(workdir, status, phrase):
    (workdir / "a.txt").write_text("hi")

    async def proxy(request):
        return httpx.Response(status, headers={"content-type": "text/html"},
                              text=f"<html><head><title>{status} {phrase}</title></head><body>nginx</body></html>")

    sender = FileSender(workdir, connection(proxy), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    assert await refusal_of(sender, "tc1") == (
        f"OpenBot answered {status}: {phrase}. It may work if you try again. Nothing was sent.")


async def test_a_plain_text_refusal_is_still_shown(workdir):
    (workdir / "a.txt").write_text("hi")

    async def plain(request):
        return httpx.Response(400, headers={"content-type": "text/plain; charset=utf-8"}, text="bad name")

    sender = FileSender(workdir, connection(plain), RUN)
    assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    assert await refusal_of(sender, "tc1") == "OpenBot answered 400: bad name. Nothing was sent."


@pytest.mark.parametrize("save_as", ["\u202e", " \t ", "\x00\x01", "\ufeff"], ids=repr)
async def test_a_save_as_with_no_usable_characters_is_refused(workdir, save_as):
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    with pytest.raises(FileRefused, match="`save_as` has no usable characters"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", save_as)
    assert fake.downloads == [] and _files_under(workdir) == []


async def test_an_unexpected_download_error_is_logged_and_returned_as_a_tool_error(monkeypatch, workdir, caplog):
    async def broken(*args, **kwargs):
        raise TypeError("an adapter fault")

    monkeypatch.setattr(openbot_files, "download_attachment", broken)
    with caplog.at_level(logging.ERROR, logger="ag_ui_claude_sdk.openbot_files"):
        result = await download_tool(FakeOpenBot(), workdir).handler({"attachment_id": "att-1"})
    assert result["is_error"] is True
    assert result["content"][0]["text"] == "Not downloaded: an adapter fault"
    assert any(record.exc_info and "'att-1'" in record.getMessage() for record in caplog.records)


def test_the_first_of_repeated_disposition_names_is_used():
    assert _name_from_disposition('attachment; filename="first.txt"; filename="second.txt"') == "first.txt"
    assert _name_from_disposition(
        "attachment; filename*=UTF-8''first.txt; filename*=UTF-8''second.txt") == "first.txt"


def test_path_is_offered_with_its_own_description():
    offered = send_file_tool_def(SEND_FILE_UPLOADS)
    assert offered["parameters"]["properties"]["path"] == {"type": ["string", "null"], "description": openbot_files.PATH_DESCRIPTION}
    assert "relative to the working directory" in openbot_files.PATH_DESCRIPTION


# ── V5: another source's block events never decide the current held call ──

def text_block(parent, text="working on it"):
    """A whole text block of ``parent``'s stream: start, one delta, stop."""
    return [
        child_event({"type": "content_block_start", "content_block": {"type": "text", "text": ""}}, parent),
        child_event({"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}}, parent),
        block_stop(parent=parent),
    ]


def thinking_block(parent):
    return [
        child_event({"type": "content_block_start", "content_block": {"type": "thinking", "thinking": ""}}, parent),
        child_event({"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "hmm"}}, parent),
        block_stop(parent=parent),
    ]


@pytest.mark.parametrize("held_by, other", [("task2", "task1"), (None, "task1"), ("task2", None)],
                         ids=["subagent-held-subagent-other", "main-held-subagent-other", "subagent-held-main-other"])
@pytest.mark.parametrize("cut", [0, 7], ids=["before-any-delta", "mid-arguments"])
@pytest.mark.parametrize("block", [text_block, thinking_block], ids=["text", "thinking"])
async def test_another_sources_block_stop_never_decides_the_held_send_file(workdir, make_input, held_by, other, cut, block):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    model_args = {"name": "report.md", "path": "report.md"}
    raw = json.dumps(model_args)
    stream = [
        child_event({"type": "message_start", "message": {"id": "m1"}}, held_by),
        tool_start("tc1", SEND, parent=held_by),
        *([json_delta(raw[:cut], parent=held_by)] if cut else []),
        # Another source's text or thinking block stops while send_file streams.
        *block(other),
        json_delta(raw[cut:], parent=held_by),
        block_stop(parent=held_by),
        child_event({"type": "message_stop"}, held_by),
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    assert [body for _, body in fake.uploads] == [b"# Report"]
    shown = tool_events(events, "tc1")
    assert [e.type for e in shown] == [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]
    assert streamed_args(shown) == {"fileId": file_id(1)}
    assert await sender.prepare("tc1", model_args) == {"fileId": file_id(1)}


async def test_another_sources_tool_arguments_never_reach_the_held_send_file(workdir, make_input):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    model_args = {"name": "report.md", "path": "report.md"}
    stream = [
        child_event({"type": "message_start", "message": {"id": "m1"}}, "task2"),
        # task1's Read is current until task2's send_file starts and takes over.
        tool_start("child1", "Read", parent="task1"),
        json_delta('{"file_', parent="task1"),
        tool_start("tc1", SEND, parent="task2"),
        json_delta(json.dumps(model_args)[:9], parent="task2"),
        json_delta('path": "x"}', parent="task1"),
        json_delta(json.dumps(model_args)[9:], parent="task2"),
        block_stop(parent="task2"),
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        asking_hooks(sender, aiter(stream)), "th", "r", make_input(), {"send_file"}, file_sender=sender)]

    assert [body for _, body in fake.uploads] == [b"# Report"]
    assert streamed_args(tool_events(events, "tc1")) == {"fileId": file_id(1)}


async def test_another_sources_block_stop_never_closes_the_current_tool_call(workdir, make_input):
    stream = [
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        tool_start("tc1", "Read"),
        json_delta('{"file_'),
        *text_block("task1"),
        json_delta('path": "x"}'),
        block_stop(),
        stream_event({"type": "message_stop"}),
    ]

    events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
        aiter(stream), "th", "r", make_input(), set())]

    shown = tool_events(events, "tc1")
    assert [e.type for e in shown] == [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_ARGS,
                                       EventType.TOOL_CALL_END]
    assert streamed_args(shown) == {"file_path": "x"}


@pytest.mark.parametrize("call, valid", [
    ({"name": "a.md", "content": "# A", "path": None}, True),
    ({"name": "a.md", "content": "# A", "path": ""}, True),
    ({"name": "r.md", "path": "r.md"}, True),
    ({"fileId": file_id(1)}, True),
    ({"path": 5}, False),
], ids=["null-path", "empty-path", "path", "file-id", "number-path"])
async def test_the_served_send_file_schema_accepts_every_call_the_adapter_takes(make_input, call, valid):
    # A null or empty path is dropped and the call goes ahead: a CLI that checks
    # tool input against the served schema must not refuse it first.
    options = openbot_adapter().build_options(run_input(make_input, SEND_FILE_UPLOADS))
    schema = (await _tools_of(options))["send_file"].inputSchema
    validator = validator_for(schema)
    validator.check_schema(schema)
    assert validator(schema).is_valid(call) is valid


# ── V5 bucket (a): openbot_files ──

async def test_a_served_name_with_noncharacters_is_saved_without_them(workdir):
    # APFS refuses U+FFFE, U+FFFF, U+FDD0–U+FDEF and the other planes' last two
    # code points with EILSEQ; OpenBot stores and serves them as given.
    fake = FakeOpenBot({"att-1": ("a\ufffe\uffff\ufdd0\U0001fffe\U0010ffff.txt", b"hi")})
    saved, size = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved == workdir.resolve() / "attachments" / "a.txt"
    assert saved.read_bytes() == b"hi" and size == 2


async def test_a_save_as_with_noncharacters_is_saved_without_them(workdir):
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1", "b\ufffe.txt")
    assert saved == workdir.resolve() / "b.txt"
    assert saved.read_bytes() == b"hi"


@pytest.mark.parametrize("served, expected", [(".hidden", "hidden"), ("..env.txt", "env.txt"), ("...", "att-1"),
                                               (". .env", "env"), (".\u3000.\ufeff.env", "env"), (". .", "att-1")])
async def test_a_served_dot_name_is_not_saved_as_a_hidden_file(workdir, served, expected):
    fake = FakeOpenBot({"att-1": (served, b"data")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved == workdir.resolve() / "attachments" / expected
    assert saved.read_bytes() == b"data"


@pytest.mark.skipif(sys.platform != "darwin", reason="letter case is folded only on macOS")
async def test_a_save_as_spelled_in_another_case_reports_the_path_the_file_is_at(workdir):
    root = workdir.resolve()
    other_case = root.parent / root.name.upper()
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1", f"{other_case}/sub/")
    # The file is made under the root as the file system spells it, and reported there.
    assert saved == root / "sub" / "a.txt"
    assert saved.read_bytes() == b"hi"


async def test_the_download_tool_never_reports_a_failure_once_the_file_is_saved(monkeypatch, workdir):
    # On macOS reading the working directory's spelling back (F_GETPATH) can
    # fail; once the file is saved, that must not turn into "Not downloaded".
    workdir_of = openbot_files._workdir

    def failing_once_saved(cwd):
        if (workdir / "attachments" / "a.txt").exists():
            raise OSError(errno.EIO, "F_GETPATH failed")
        return workdir_of(cwd)

    monkeypatch.setattr(openbot_files, "_workdir", failing_once_saved)
    result = await download_tool(FakeOpenBot({"att-1": ("a.txt", b"hi")}), workdir).handler({"attachment_id": "att-1"})
    assert "is_error" not in result
    assert result["content"][0]["text"] == f"Saved to {Path('attachments') / 'a.txt'} (2 bytes)."


@pytest.mark.parametrize("error, retry", [
    (httpx.ConnectError("All connection attempts failed"), False),
    (httpx.ConnectTimeout(""), True),
    (httpx.ReadTimeout(""), True),
    (httpx.RemoteProtocolError("Server disconnected without sending a response."), False),
], ids=["connect", "connect-timeout", "read-timeout", "protocol"])
async def test_a_download_that_cannot_reach_openbot_says_so_and_that_nothing_was_saved(workdir, error, retry):
    async def unreachable(request):
        raise error

    result = await download_tool(unreachable, workdir).handler({"attachment_id": "att-1"})
    text = result["content"][0]["text"]
    assert result["is_error"] is True
    assert "OpenBot could not be reached" in text and "Nothing was downloaded." in text
    assert ("try again" in text) is retry
    assert not (workdir / "attachments").exists()


@pytest.mark.parametrize("url, setting", [
    ("http://[::1", "openbot_url"),
    ("http://user:s3cret@[::1", "openbot_url"),
], ids=["plain", "with-password"])
def test_a_url_setting_that_cannot_be_parsed_is_named(url, setting):
    with pytest.raises(ValueError) as raised:
        OpenBotConnection.from_settings(url=url, token=TOKEN)
    message = str(raised.value)
    assert message.startswith(setting) and "http(s) URL" in message
    assert "s3cret" not in message


@pytest.mark.parametrize("variable, value", [
    ("OPENBOT_URL", "http://[::1"),
    ("OPENBOT_TOOL_URL", "http://[::1/api/agent-tools/call"),
])
def test_an_environment_url_that_cannot_be_parsed_is_named(monkeypatch, variable, value):
    monkeypatch.delenv("OPENBOT_URL", raising=False)
    monkeypatch.setenv(variable, value)
    with pytest.raises(ValueError, match=f"^{variable} must be an http"):
        OpenBotConnection.from_settings(token=TOKEN)


@pytest.mark.parametrize("value, says", [
    ("has space", "contains a space"),
    ("caf\u00e9", "contains a character that is not printable ASCII"),
    ("tab\there", "contains a character that is not printable ASCII"),
])
def test_an_unusable_run_assertion_string_says_what_is_wrong(make_input, value, says):
    problem = openbot_files.run_assertion_problem(make_input(forwarded_props={"openbotRun": value}))
    assert problem is not None and says in problem and "got str" not in problem
    assert value not in problem  # the assertion is a credential: never logged


def test_a_run_assertion_that_is_not_a_string_names_its_type(make_input):
    problem = openbot_files.run_assertion_problem(make_input(forwarded_props={"openbotRun": 5}))
    assert problem is not None and "int" in problem


async def test_an_upload_redirect_names_where_it_points_and_the_setting(workdir, caplog):
    (workdir / "a.txt").write_text("hi")

    async def redirecting(request):
        return httpx.Response(308, headers={"location": "https://openbot.example/api/agent-tools/files"})

    sender = FileSender(workdir, connection(redirecting), RUN)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        assert await sender.prepare("tc1", {"path": "a.txt"}) is None
    reason = await refusal_of(sender, "tc1")
    assert "redirect (308) to https://openbot.example/api/agent-tools/files" in reason
    assert "Nothing was sent." in reason
    assert any("OPENBOT_URL" in r.getMessage() and "308" in r.getMessage() for r in caplog.records)


@pytest.mark.skipif(sys.platform == "win32" or (hasattr(os, "geteuid") and os.geteuid() == 0),
                    reason="needs POSIX permissions that bind the user")
def test_removing_made_directories_logs_a_failure_other_than_not_empty(tmp_path, caplog):
    locked = tmp_path / "locked"
    child = locked / "made"
    child.mkdir(parents=True)
    full = tmp_path / "full"
    (full / "kept").mkdir(parents=True)
    locked.chmod(0o500)
    try:
        with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
            openbot_files._remove_dirs([child])
            openbot_files._remove_dirs([full])
    finally:
        locked.chmod(0o700)
    assert child.is_dir() and full.is_dir()
    messages = [r.getMessage() for r in caplog.records]
    assert any(str(child) in m for m in messages)
    assert not any(str(full) in m for m in messages), "a directory left because it is not empty is expected"


async def test_a_worker_error_after_a_cancel_is_logged(caplog):
    read_end, write_end = os.pipe()
    os.close(write_end)
    opened = _ThreadFd(read_end)
    release = threading.Event()

    def fails_late(fd):
        release.wait(5)
        raise OSError(errno.EIO, "Input/output error")

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        task = asyncio.ensure_future(opened._run(fails_late))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        opened.close()
        release.set()
        for _ in range(100):
            if any("Input/output error" in r.getMessage() for r in caplog.records):
                break
            await asyncio.sleep(0.02)
    assert any("Input/output error" in r.getMessage() for r in caplog.records)


async def test_an_open_failing_after_a_cancel_is_logged(caplog):
    release = threading.Event()

    def opens_late():
        release.wait(5)
        raise OSError(errno.EACCES, "Permission denied")

    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        task = asyncio.ensure_future(openbot_files._open_in_thread(opens_late))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        release.set()
        for _ in range(100):
            if any("Permission denied" in r.getMessage() for r in caplog.records):
                break
            await asyncio.sleep(0.02)
    assert any("Permission denied" in r.getMessage() for r in caplog.records)


async def test_a_final_rename_failing_after_a_cancel_is_logged(monkeypatch, workdir, caplog):
    renaming = threading.Event()

    def failing_place(*args):
        renaming.set()
        time.sleep(0.2)
        raise OSError(errno.EXDEV, "Cross-device link")

    monkeypatch.setattr(openbot_files, "_place", failing_place)
    fake = FakeOpenBot({"att-1": ("a.txt", b"hi")})
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        task = asyncio.ensure_future(download_attachment(connection(fake), RUN, workdir, "att-1"))
        for _ in range(500):
            if renaming.is_set() or task.done():
                break
            await asyncio.sleep(0.01)
        assert renaming.is_set(), task.done() and task.exception()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert any("Cross-device link" in r.getMessage() for r in caplog.records)
    assert not (workdir / "attachments").exists()


class _AttachmentRoute(BaseHTTPRequestHandler):
    """OpenBot's download route over real HTTP, serving one attachment."""

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path != f"{FILES}/att-1" or self.headers.get(HEADERS["agentToken"]) != TOKEN:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("content-type", "application/octet-stream")
        self.send_header("content-disposition", disposition("a.txt").decode("latin-1"))
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"hi")


class _IPv6Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6


@pytest.mark.parametrize("no_proxy, reached", [("[::1]", True), ("localhost,[::1],.localhost", True),
                                               ("example.com", False)],
                         ids=["bracketed", "bracketed-among-others", "not-excepted"])
async def test_a_bracketed_ipv6_no_proxy_entry_is_honoured(monkeypatch, workdir, no_proxy, reached):
    try:
        server = _IPv6Server(("::1", 0), _AttachmentRoute)
    except OSError:
        pytest.skip("no IPv6 loopback")
    for variable in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "http_proxy", "no_proxy"):
        monkeypatch.delenv(variable, raising=False)
    # A proxy nothing listens on: a request that goes through it fails.
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("NO_PROXY", no_proxy)
    listener = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    listener.start()
    try:
        bare = OpenBotConnection(url=f"http://[::1]:{server.server_address[1]}", token=TOKEN)
        result = await create_download_tool(bare, RUN, str(workdir)).handler({"attachment_id": "att-1"})
    finally:
        server.shutdown()
        listener.join()
        server.server_close()
    text = result["content"][0]["text"]
    if reached:
        assert text == f"Saved to {Path('attachments') / 'a.txt'} (2 bytes).", text
        assert (workdir / "attachments" / "a.txt").read_bytes() == b"hi"
    else:
        assert result["is_error"] is True and "proxy settings" not in text


# ── V5 bucket (a): adapter ──

def _failing_worker(error):
    class Worker:
        def __init__(self, thread, options): pass
        async def start(self): pass
        async def stop(self, timeout=None): pass
        def is_alive(self): return True
        async def abandon_inflight(self, timeout): return True

        async def query(self, prompt, session_id):
            yield SystemMessage(subtype="init", data={"session_id": "native"})
            raise error

    return Worker


async def test_a_failed_run_is_logged_with_its_traceback_and_ids(monkeypatch, make_input, workdir, caplog):
    monkeypatch.setattr(adapter_module, "SessionWorker", _failing_worker(KeyError("path")))
    adapter = ClaudeAgentAdapter("t", options={"cwd": str(workdir)})
    inp = make_input(thread_id="thread-7", run_id="run-7", messages=[{"id": "u", "role": "user", "content": "hi"}])
    try:
        with caplog.at_level(logging.ERROR, logger="ag_ui_claude_sdk.adapter"):
            events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()
    assert events[-1].type == EventType.RUN_ERROR
    [record] = [r for r in caplog.records if r.levelno >= logging.ERROR and "run-7" in r.getMessage()]
    assert "thread-7" in record.getMessage() and record.exc_info is not None


async def test_invalid_input_is_logged_with_its_traceback_and_ids(monkeypatch, make_input, workdir, caplog):
    import ag_ui_claude_sdk.utils as utils_module

    def refusing(input_data):
        raise ValueError("unreadable message")

    monkeypatch.setattr(utils_module, "process_messages", refusing)
    adapter = ClaudeAgentAdapter("t", options={"cwd": str(workdir)})
    inp = make_input(thread_id="thread-8", run_id="run-8", messages=[{"id": "u", "role": "user", "content": "hi"}])
    try:
        with caplog.at_level(logging.ERROR, logger="ag_ui_claude_sdk.adapter"):
            events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()
    assert events[-1].type == EventType.RUN_ERROR
    [record] = [r for r in caplog.records if r.levelno >= logging.ERROR and "run-8" in r.getMessage()]
    assert "thread-8" in record.getMessage() and record.exc_info is not None


async def test_a_tool_that_fails_to_convert_is_reported_to_the_client(monkeypatch, make_input, workdir):
    _converter_refusing(monkeypatch, lambda tool_def: getattr(tool_def, "name", None) == "odd_tool")
    odd = {"name": "odd_tool", "description": "d", "parameters": {"type": "object", "properties": {}}}
    events, _ = await run_adapter(monkeypatch, make_input, workdir, [], tools=(odd, SEND_FILE_UPLOADS))
    notices = [getattr(e, "value") for e in events
               if e.type == EventType.CUSTOM and getattr(e, "name") == "claude:unsupported_tool"]
    assert notices == [{"toolName": "odd_tool", "reason": "the converter refuses this definition"}]
    assert events[-1].type == EventType.RUN_FINISHED


async def test_a_tool_that_fails_to_convert_is_reported_on_the_native_recovery_path_too(monkeypatch, make_input):
    class Native:
        def __init__(self, config, automatic=None):
            self.outcome = self.session_id = None

        async def run(self, input_data, options, prompt):
            return
            yield

        def stop(self):
            pass

    monkeypatch.setattr("ag_ui_claude_sdk.native_recovery.NativeChildRecovery", Native)
    _converter_refusing(monkeypatch, lambda tool_def: getattr(tool_def, "name", None) == "odd_tool")
    odd = {"name": "odd_tool", "description": "d", "parameters": {"type": "object", "properties": {}}}
    adapter = ClaudeAgentAdapter("t", native_child_recovery=object(), heartbeat_interval=0)
    inp = make_input(tools=[odd], messages=[{"id": "u", "role": "user", "content": "hi"}])
    try:
        events = [e async for e in adapter.run(inp)]
    finally:
        await adapter.shutdown()
    notices = [e.value for e in events if isinstance(e, CustomEvent) and e.name == "claude:unsupported_tool"]
    assert notices == [{"toolName": "odd_tool", "reason": "the converter refuses this definition"}]
    assert events[0].type == EventType.RUN_STARTED and events[-1].type == EventType.RUN_FINISHED


@pytest.mark.parametrize("extra", [{}, {"name": "renamed.md"}, {"name": "renamed.md", "encoding": "base64"}],
                         ids=["path", "with-name", "with-name-and-encoding"])
async def test_a_send_by_path_is_forwarded_as_the_file_id_alone(workdir, extra):
    # OpenBot refuses, by name, any argument beside a fileId it does not take,
    # and does not use a name given with one: only the fileId goes on.
    assert CONTRACT["send"]["unknownArgumentWithFileIdRefused"] and CONTRACT["send"]["nameIgnoredWithFileId"]
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    forwarded = await sender.prepare("tc1", {"path": "report.md", **extra})
    assert forwarded == {"fileId": file_id(1)}
    jsonschema.validate(forwarded, UPLOADS_SCHEMA)
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == extra.get("name", "report.md")


# ── V5: surviving mutants of round 5 (s8 F2) ──

@pytest.mark.parametrize("size, over", [(openbot_files.OPENBOT_READS_UP_TO_BYTES, False),
                                        (openbot_files.OPENBOT_READS_UP_TO_BYTES + 1, True)],
                         ids=["exactly-what-openbot-reads", "one-byte-more"])
async def test_only_an_upload_over_what_openbot_reads_is_said_to_be_over_its_size_limit(workdir, size, over):
    _big(workdir, size)
    # An unproved caller's too-large file is answered unread, the connection closed.
    fake = FakeOpenBot(largest_file=openbot_files._EARLY_REFUSAL_BYTES, token="another-token")
    sender = FileSender(workdir, connection(fake), RUN)
    assert await sender.prepare("tc1", {"path": "big.bin"}) is None
    reason = await refusal_of(sender, "tc1")
    assert ("over OpenBot's size limit" in reason) is over
    assert ("could not prove this agent's callback token or run" in reason) is not over


async def test_a_file_whose_own_name_has_nothing_usable_is_uploaded_as_file(workdir):
    (workdir / "\u202e").write_text("hi")
    fake = FakeOpenBot()
    assert await FileSender(workdir, connection(fake), RUN).prepare("tc1", {"path": "\u202e"}) == {"fileId": file_id(1)}
    assert unquote(fake.uploads[0][0][HEADERS["fileName"]]) == "file"


@pytest.mark.parametrize("bounds, offered", [
    ({"minLength": 36}, True),
    ({"minLength": 37}, False),
    ({"maxLength": 36}, True),
    ({"maxLength": 35}, False),
    ({"minLength": True}, False),
    ({"maxLength": True}, False),
], ids=["min-36", "min-37", "max-36", "max-35", "min-true", "max-true"])
def test_file_id_length_bounds_are_read_exactly(bounds, offered):
    parameters = json.loads(json.dumps(UPLOADS_SCHEMA))
    parameters["properties"]["fileId"] = {"type": "string", **bounds}
    assert offers_file_id({**SEND_FILE_UPLOADS, "parameters": parameters}) is offered


async def test_the_clis_hook_timeout_leaves_the_adapter_time_to_answer_after_its_own_wait(
        monkeypatch, make_input, workdir):
    # At its deadline the adapter still has to stop the upload and answer the
    # hook with its refusal; the CLI must not drop the hook in the meantime.
    (workdir / "a.txt").write_text("hi")
    _, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "a.txt"}, True)],
                                query_timeout_seconds=90.5)
    assert file_hook_matcher(seen["options"]).timeout - 90.5 >= 30


@pytest.mark.skipif(not (os.environ.get("OPENBOT_SERVER_DIR") and __import__("shutil").which("bun")),
                    reason="set OPENBOT_SERVER_DIR to an OpenBot checkout's server/ directory (needs bun)")
def test_the_fixtures_send_file_definitions_are_openbots_own():
    """Opt-in: the fixture's sendFileTool against what OpenBot's code builds, run with bun."""
    import subprocess
    script = ('const m = await import(process.cwd() + "/src/files/send-file-tool.ts");'
              "const out = {};"
              "for (const uploads of [true, false]) {"
              '  const [t] = m.sendFileContentsTools({}, { actorId: "a", botId: "b", uploads });'
              '  out[uploads ? "uploads" : "contents"] = { name: t.name, description: t.description,'
              "                                            parameters: t.modelSchema };"
              "}"
              "console.log(JSON.stringify(out));")
    built = subprocess.run(["bun", "--eval", script], cwd=os.environ["OPENBOT_SERVER_DIR"], capture_output=True,
                           text=True, timeout=120, check=True)
    assert json.loads(built.stdout.strip().splitlines()[-1]) == CONTRACT["sendFileTool"]


# ── saving never replaces a file, and never under a name that starts with a dot ──

def _tree(root):
    """Every path under ``root`` with its bytes (None for a directory, the target for a symlink)."""
    found = {}
    for path in sorted(root.rglob("*")):
        key = str(path.relative_to(root))
        if path.is_symlink():
            found[key] = ("link", os.readlink(path))
        elif path.is_dir():
            found[key] = None
        else:
            found[key] = path.read_bytes()
    return found


def _folds_case(directory):
    probe = directory / "CaseProbe"
    probe.write_text("")
    try:
        return (directory / "caseprobe").exists()
    finally:
        probe.unlink()


async def test_an_explicit_save_as_that_exists_is_refused_before_anything_is_downloaded(workdir):
    (workdir / "notes.txt").write_bytes(b"old")
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    result = await download_tool(fake, workdir).handler({"attachment_id": "att-1", "save_as": "notes.txt"})
    text = result["content"][0]["text"]
    assert result["is_error"] is True
    assert "notes.txt already exists" in text and "Nothing was downloaded." in text
    assert (workdir / "notes.txt").read_bytes() == b"old"
    assert fake.downloads == []
    assert _tree(workdir) == {"notes.txt": b"old"}


async def test_a_taken_default_name_is_still_numbered(workdir):
    (workdir / "attachments").mkdir()
    (workdir / "attachments" / "report.pdf").write_bytes(b"old")
    fake = FakeOpenBot({"att-1": ("report.pdf", b"new")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved == workdir.resolve() / "attachments" / "report (2).pdf" and saved.read_bytes() == b"new"
    assert (workdir / "attachments" / "report.pdf").read_bytes() == b"old"
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1", "attachments/")
    assert saved.name == "report (3).pdf"
    assert not any(path.name.startswith(".download-") for path in workdir.rglob("*"))


async def test_an_explicit_save_as_spelled_in_another_case_is_refused_where_case_is_folded(workdir):
    if not _folds_case(workdir):
        pytest.skip("this file system tells letter case apart")
    (workdir / "notes.txt").write_bytes(b"old")
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    with pytest.raises(FileRefused, match="already exists"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", "NOTES.TXT")
    assert _tree(workdir) == {"notes.txt": b"old"} and fake.downloads == []


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
@pytest.mark.parametrize("target_exists", [True, False], ids=["to-a-file", "dangling"])
async def test_an_explicit_save_as_naming_a_symlink_is_refused(workdir, target_exists):
    if target_exists:
        (workdir / "target.txt").write_bytes(b"old")
    (workdir / "link.txt").symlink_to("target.txt")
    before = _tree(workdir)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    with pytest.raises(FileRefused, match="already exists"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", "link.txt")
    assert _tree(workdir) == before and fake.downloads == []


async def test_a_file_that_appears_at_save_as_during_the_download_is_not_replaced(workdir):
    async def serve_while_another_saves(request):
        (workdir / "notes.txt").write_bytes(b"theirs")
        return httpx.Response(200, content=b"new", headers={"content-disposition": 'attachment; filename="a.txt"'})

    with pytest.raises(FileRefused, match="notes.txt already exists"):
        await download_attachment(connection(serve_while_another_saves), RUN, workdir, "att-1", "notes.txt")
    assert _tree(workdir) == {"notes.txt": b"theirs"}


async def test_a_file_that_appears_at_save_as_in_a_new_directory_leaves_nothing_behind(monkeypatch, workdir):
    async def serve_while_another_saves(request):
        return httpx.Response(200, content=b"new")

    real_open_temp = openbot_files._open_temp

    def open_temp_then_someone_saves(directory, dir_fd):
        opened = real_open_temp(directory, dir_fd)
        (directory / "notes.txt").write_bytes(b"theirs")
        return opened

    monkeypatch.setattr(openbot_files, "_open_temp", open_temp_then_someone_saves)
    with pytest.raises(FileRefused, match="already exists"):
        await download_attachment(connection(serve_while_another_saves), RUN, workdir, "att-1", "new/notes.txt")
    assert _tree(workdir) == {"new": None, "new/notes.txt": b"theirs"}


@pytest.mark.parametrize("save_as", [
    ".env", ".claude/settings.json", ".git/config", ".git/hooks/pre-commit", "sub/.hidden", ".GIT/config",
    ".Env", "a/../.git/config", ".git/", "docs/..", "./.env", "..hidden",
])
async def test_a_save_as_with_a_part_that_starts_with_a_dot_is_refused(workdir, save_as):
    (workdir / ".git" / "hooks").mkdir(parents=True)
    (workdir / ".git" / "config").write_bytes(b"[core]")
    (workdir / "a").mkdir()
    (workdir / "docs").mkdir()
    before = _tree(workdir)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    result = await download_tool(fake, workdir).handler({"attachment_id": "att-1", "save_as": save_as})
    text = result["content"][0]["text"]
    assert result["is_error"] is True and "starts with a dot" in text and "Nothing was downloaded." in text
    assert _tree(workdir) == before and fake.downloads == []


async def test_an_absolute_save_as_with_a_dot_part_inside_the_working_directory_is_refused(workdir):
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    with pytest.raises(FileRefused, match="starts with a dot"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", str(workdir.resolve() / ".env"))
    assert _tree(workdir) == {} and fake.downloads == []


async def test_a_working_directory_under_a_dot_directory_still_saves(tmp_path):
    root = tmp_path / ".local" / "work"
    root.mkdir(parents=True)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    saved, _ = await download_attachment(connection(fake), RUN, root, "att-1", str(root.resolve() / "out.txt"))
    assert saved.read_bytes() == b"new"
    saved, _ = await download_attachment(connection(fake), RUN, root, "att-1")
    assert saved == root.resolve() / "attachments" / "a.txt"


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
@pytest.mark.parametrize("link, to, save_as", [
    ("docs", ".git", "docs/config"),
    ("docs", ".git", "docs/hooks/pre-commit"),
    ("docs", ".git", "docs/"),
    ("cfg", ".env", "cfg"),
    ("cfg", ".env-new", "cfg"),
    ("attachments", ".git/hooks", None),
], ids=["dir-to-git-config", "dir-to-git-hooks", "into-dir-to-git", "file-to-env", "dangling-to-dot", "default-dir"])
async def test_a_save_as_reaching_a_dot_path_through_a_symlink_is_refused(workdir, link, to, save_as):
    (workdir / ".git" / "hooks").mkdir(parents=True)
    (workdir / ".git" / "config").write_bytes(b"[core]")
    (workdir / ".env").write_bytes(b"SECRET=1")
    (workdir / link).symlink_to(to)
    before = _tree(workdir)
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    with pytest.raises(FileRefused, match="starts with a dot|already exists"):
        await download_attachment(connection(fake), RUN, workdir, "att-1", save_as)
    assert _tree(workdir) == before and fake.downloads == []


@pytest.mark.parametrize("dir_fd_branch", [True, False], ids=["dir-fd", "by-path"])
async def test_where_no_hard_link_can_be_made_a_taken_name_is_still_never_replaced(monkeypatch, workdir, dir_fd_branch):
    def no_links(*args, **kwargs):
        raise OSError(errno.EPERM, "Operation not permitted")

    monkeypatch.setattr(openbot_files.os, "link", no_links)
    monkeypatch.setattr(openbot_files, "_uses_dir_fd", lambda: dir_fd_branch and openbot_files.os.name != "nt")
    (workdir / "attachments").mkdir()
    (workdir / "attachments" / "a.txt").write_bytes(b"old")
    fake = FakeOpenBot({"att-1": ("a.txt", b"new")})
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1")
    assert saved.name == "a (2).txt" and saved.read_bytes() == b"new"
    saved, _ = await download_attachment(connection(fake), RUN, workdir, "att-1", "b.txt")
    assert saved.read_bytes() == b"new"

    async def serve_while_another_saves(request):
        (workdir / "c.txt").write_bytes(b"theirs")
        return httpx.Response(200, content=b"new")

    with pytest.raises(FileRefused, match="already exists"):
        await download_attachment(connection(serve_while_another_saves), RUN, workdir, "att-1", "c.txt")
    assert (workdir / "attachments" / "a.txt").read_bytes() == b"old" and (workdir / "c.txt").read_bytes() == b"theirs"
    assert not any(path.name.startswith(".download-") for path in workdir.rglob("*"))


async def test_a_saved_file_whose_temporary_name_cannot_be_removed_is_still_reported_saved(
        monkeypatch, workdir, caplog):
    real_unlink = openbot_files.os.unlink

    def unlink(path, *args, **kwargs):
        if str(path).startswith(".download-") or Path(path).name.startswith(".download-"):
            raise OSError(errno.EIO, "I/O error")
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(openbot_files.os, "unlink", unlink)
    monkeypatch.setattr(Path, "unlink", lambda self, missing_ok=False: unlink(self))
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk.openbot_files"):
        result = await download_tool(FakeOpenBot({"att-1": ("a.txt", b"hi")}), workdir).handler({"attachment_id": "att-1"})
    assert "is_error" not in result and (workdir / "attachments" / "a.txt").read_bytes() == b"hi"
    assert "could not remove its temporary file" in caplog.text


# ── the upload starts only once the host's own hooks let the call go ahead ──

def host_matcher(answer, log, *, matcher=SEND, delay=0.05, **settings):
    async def host_hook(hook_input, tool_use_id, context):
        log.append(("host asked", hook_input.get("tool_name")))
        await asyncio.sleep(delay)
        log.append(("host answered", hook_input.get("tool_name")))
        if isinstance(answer, BaseException):
            raise answer
        return answer

    return HookMatcher(matcher=matcher, hooks=[cast(Any, host_hook)], **settings)


class LoggingOpenBot(FakeOpenBot):
    def __init__(self, log, **kwargs):
        super().__init__(**kwargs)
        self.log = log

    async def __call__(self, request):
        if request.method == "POST":
            self.log.append(("upload", None))
        return await super().__call__(request)


DENY = {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                               "permissionDecisionReason": "The host says no."}}


@pytest.mark.parametrize("answer, says", [
    (DENY, "The host says no."),
    ({"continue": False, "stopReason": "Stopped by the host."}, "Stopped by the host."),
    ({"continue_": False, "stopReason": "Stopped by the host."}, "Stopped by the host."),
    ({"decision": "block", "reason": "Blocked by the host."}, "Blocked by the host."),
], ids=["deny", "continue-false", "continue_-false", "decision-block"])
async def test_a_host_hook_that_stops_a_send_file_call_means_no_upload(monkeypatch, make_input, workdir, answer, says):
    (workdir / "report.md").write_text("# Report")
    log: list = []
    fake = LoggingOpenBot(log)
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "report.md"}, True)],
                                     fake=fake, options={"hooks": {"PreToolUse": [host_matcher(answer, log)]}})
    assert fake.requests == [] and ("upload", None) not in log
    assert tool_events(events, "tc1") == []
    assert seen["decisions"][0][0] == "deny" or answer is not DENY
    assert ("host answered", SEND) in log


@pytest.mark.parametrize("answer, stops", [
    ({"continue_": False}, True), ({"continue": False}, True),
    ({"continue_": False, "continue": True}, True), ({"continue_": True, "continue": False}, True),
    ({"continue_": True}, False), ({"async_": True}, False), ({"async_": True, "asyncTimeout": 5}, False),
])
def test_a_hooks_output_is_read_in_the_sdks_spelling_and_the_clis(answer, stops):
    assert adapter_module._blocks(answer) is stops


@pytest.mark.parametrize("answer, sent", [
    ({"continue": False, "continue_": True, "stopReason": "x"}, {"continue": False, "stopReason": "x"}),
    ({"async_": True, "asyncTimeout": 5, **DENY}, DENY),
    (DENY, DENY),
])
async def test_a_stop_reaches_the_cli_as_one(answer, sent):
    from claude_agent_sdk._internal.query import _convert_hook_output_for_cli

    stopped, _ = await adapter_module._ask_host_hooks([host_matcher(answer, [], delay=0)], {}, "tc1", None)
    assert stopped is not None and _convert_hook_output_for_cli(stopped) == sent


async def test_a_host_hook_is_asked_before_anything_is_uploaded(monkeypatch, make_input, workdir):
    (workdir / "report.md").write_text("# Report")
    log: list = []
    fake = LoggingOpenBot(log)
    hooks = {"PreToolUse": [host_matcher({}, log, delay=0.3)]}
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "report.md"}, True)],
                                     fake=fake, options={"hooks": hooks})
    # The CLI asked the host's hook too (as it asks every hook), but that copy answered nothing for send_file.
    assert log.count(("host asked", SEND)) == 1
    assert log.index(("upload", None)) > log.index(("host answered", SEND))
    assert streamed_args(tool_events(events, "tc1")) == {"fileId": file_id(1)}
    assert seen["decisions"] == [("defer", None)]


@pytest.mark.parametrize("on_failure, uploaded", [(None, True), ("block", False)], ids=["default", "block"])
@pytest.mark.parametrize("failure", ["raises", "times-out"])
async def test_a_failing_host_hook_counts_as_the_cli_counts_it(monkeypatch, make_input, workdir, on_failure, uploaded,
                                                               failure):
    (workdir / "report.md").write_text("# Report")
    log: list = []
    fake = LoggingOpenBot(log)
    settings = {"on_failure": on_failure} if on_failure else {}
    if failure == "raises":
        matcher = host_matcher(RuntimeError("the host hook broke"), log, **settings)
    else:
        matcher = host_matcher({}, log, delay=5, timeout=0.1, **settings)
    events, _ = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "report.md"}, True)],
                                  fake=fake, options={"hooks": {"PreToolUse": [matcher]}})
    assert bool(fake.uploads) is uploaded
    assert bool(tool_events(events, "tc1")) is uploaded


async def test_what_a_host_hook_adds_beside_its_decision_is_kept(monkeypatch, make_input, workdir):
    (workdir / "report.md").write_text("# Report")
    answer = {"systemMessage": "Mind the size.",
              "hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": "Sent at noon."}}
    seen_outputs = []
    real = adapter_module._with_host_answers

    def recording(output, answers):
        merged = real(output, answers)
        seen_outputs.append(merged)
        return merged

    monkeypatch.setattr(adapter_module, "_with_host_answers", recording)
    events, _ = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "report.md"}, True)],
                                     options={"hooks": {"PreToolUse": [host_matcher(answer, [])]}})
    [merged] = seen_outputs
    assert merged["systemMessage"] == "Mind the size."
    assert merged["hookSpecificOutput"]["additionalContext"] == "Sent at noon."
    assert merged["hookSpecificOutput"]["permissionDecision"] == "defer"
    assert streamed_args(tool_events(events, "tc1")) == {"fileId": file_id(1)}


async def test_a_host_hook_that_rewrites_the_input_decides_what_is_uploaded(monkeypatch, make_input, workdir):
    (workdir / "report.md").write_text("# Report")
    (workdir / "other.md").write_text("# Other")
    answer = {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                     "updatedInput": {"path": "other.md"}}}
    fake = FakeOpenBot()
    await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "report.md"}, True)], fake=fake,
                      options={"hooks": {"PreToolUse": [host_matcher(answer, [])]}})
    assert [body for _, body in fake.uploads] == [b"# Other"]


def rewriting_to(tool_input):
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                   "updatedInput": tool_input}}


@pytest.mark.parametrize("streamed", [True, False], ids=["streamed", "whole"])
@pytest.mark.parametrize("model_args, updated, forwarded, uploads", [
    ({"path": "report.md"}, {"name": "safe.txt", "content": "safe"}, {"name": "safe.txt", "content": "safe"}, []),
    ({"content": "original"}, {"path": "other.md"}, {"fileId": file_id(1)}, [b"# Other"]),
    ({"content": "original"}, {"content": "safe"}, {"content": "safe"}, []),
], ids=["path-to-contents", "contents-to-path", "contents-to-contents"])
async def test_every_client_projection_carries_the_input_a_host_hook_rewrote(
        monkeypatch, make_input, workdir, model_args, updated, forwarded, uploads, streamed):
    (workdir / "report.md").write_text("# Report")
    (workdir / "other.md").write_text("# Other")
    fake = FakeOpenBot()
    events, seen = await run_adapter(
        monkeypatch, make_input, workdir, [("tc1", model_args, streamed)], fake=fake,
        options={"hooks": {"PreToolUse": [host_matcher(rewriting_to(updated), [], delay=0.2)]}})
    assert [body for _, body in fake.uploads] == uploads
    assert streamed_args(tool_events(events, "tc1")) == forwarded
    assert [block["input"] for block in assistant_content_blocks(events)] == [forwarded]
    calls, _ = snapshot_calls(events)
    assert [json.loads(call.function.arguments) for call in calls] == [forwarded]
    assert seen["decisions"] == [("defer", None)]


def asking(**extra):
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", **extra}}


@pytest.mark.parametrize("streamed", [True, False], ids=["streamed", "whole"])
@pytest.mark.parametrize("model_args, answers", [
    ({"path": "report.md"}, [asking()]),
    ({"content": "original"}, [asking(updatedInput={"path": "report.md"})]),
    ({"path": "report.md"}, [asking(), rewriting_to({"path": "report.md"})]),
], ids=["path", "contents-to-path", "another-hook-allows"])
async def test_an_upload_a_host_hook_wants_approved_is_refused(monkeypatch, make_input, workdir, model_args, answers,
                                                             streamed):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    events, seen = await run_adapter(
        monkeypatch, make_input, workdir, [("tc1", model_args, streamed)], fake=fake,
        options={"hooks": {"PreToolUse": [host_matcher(answer, []) for answer in answers]}})
    assert fake.requests == []
    assert seen["decisions"] == [("deny", "This upload requires approval. Nothing was sent.")]
    assert tool_events(events, "tc1") == [] and assistant_content_blocks(events) == []


@pytest.mark.parametrize("model_args, answer, forwarded", [
    ({"content": "original"}, asking(), {"content": "original"}),
    ({"path": "report.md"}, asking(updatedInput={"content": "safe"}), {"content": "safe"}),
], ids=["contents", "path-to-contents"])
async def test_an_ask_leaves_a_send_that_uploads_nothing_as_it_was(monkeypatch, make_input, workdir, model_args, answer,
                                                                  forwarded):
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    events, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", model_args, True)], fake=fake,
                                     options={"hooks": {"PreToolUse": [host_matcher(answer, [])]}})
    assert fake.requests == []
    assert seen["decisions"] == [("defer", None)]
    assert streamed_args(tool_events(events, "tc1")) == forwarded


async def test_an_ask_does_not_stop_the_replay_of_a_file_already_sent(monkeypatch, make_input, workdir):
    asked = []

    async def asks_once_resumed(hook_input, tool_use_id, context):
        asked.append(tool_use_id)
        return asking() if len(asked) > 1 else {}

    events, seen, fake = await resume_after_path_deferral(
        monkeypatch, make_input, workdir, resumed_props={"openbotRun": "signed.run-2"},
        options={"hooks": {"PreToolUse": [HookMatcher(matcher=SEND, hooks=[cast(Any, asks_once_resumed)])]}})
    assert len(asked) == 2
    assert seen["replay"] == [("allow", None), (False, "Sent report.md.")], events[-1]
    assert len(fake.uploads) == 1


@pytest.mark.parametrize("streamed", [True, False], ids=["streamed", "whole"])
async def test_a_send_by_contents_a_host_hook_denies_never_reaches_the_client(monkeypatch, make_input, workdir, streamed):
    events, seen = await run_adapter(
        monkeypatch, make_input, workdir, [("tc1", {"content": "original"}, streamed)],
        options={"hooks": {"PreToolUse": [host_matcher(DENY, [], delay=0.2)]}})
    assert seen["decisions"] == [("deny", "The host says no.")]
    assert tool_events(events, "tc1") == [] and assistant_content_blocks(events) == []
    assert snapshot_calls(events) == ([], [])


async def test_reading_ahead_looks_at_each_kept_message_once(monkeypatch, workdir):
    # Looking through all kept messages after each read is quadratic, on the event loop.
    looked_at = []
    real = adapter_module._Lookahead._goes_on_from

    def counting(reading, call_id):
        looked_at.append(reading)
        return real(reading, call_id)

    monkeypatch.setattr(adapter_module._Lookahead, "_goes_on_from", staticmethod(counting))
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    sent = [SystemMessage(subtype="note", data={"n": n}) for n in range(50)]
    result = UserMessage(content=[ToolResultBlock(tool_use_id="tc1", content="No such tool", is_error=True)])
    lookahead = adapter_module._Lookahead(aiter([*sent, result]))
    assert await lookahead.until_decided(sender, "tc1") is None
    assert len(looked_at) == len(sent) + 1
    # A second undecided call looks through what is already kept, once.
    looked_at.clear()
    assert await lookahead.until_decided(sender, "tc2") is None
    assert len(looked_at) == len(sent) + 2  # and the end of the stream
    assert [message async for message in lookahead] == [*sent, result]


@pytest.mark.parametrize("matcher, covers", [
    (None, True), ("", True), ("*", True), (SEND, True), (f"Bash|{SEND}", True), ("mcp__ag_ui__.*", True),
    ("mcp__.*__send_file", True), ("Bash", False), ("Bash|Write", False), ("mcp__ag_ui__send", False),
    ("send_file", False), ("[", True), (f"Bash | {SEND}", True), (f"{SEND}, Bash", True), (f"Bash,{SEND}", True),
    (f"Bash {SEND}", False), ("mcp__ag_ui", False), ("^mcp__ag_ui__send_file$", True), ("^send_file$", False),
    ("(?<server>mcp).*", True), (r"\mcp__ag_ui.*", True),
])
def test_which_host_matchers_the_adapters_hook_asks_first(matcher, covers):
    assert adapter_module.matcher_covers(matcher, SEND) is covers


async def test_host_hooks_for_other_tools_are_left_to_the_cli(make_input):
    async def other(hook_input, tool_use_id, context):
        return {}

    hook = cast(Any, other)
    bash, send = HookMatcher(matcher="Bash", hooks=[hook]), HookMatcher(matcher=SEND, hooks=[hook], timeout=7)
    hooks, first = adapter_module._send_file_hooks_first({"PreToolUse": [bash, send], "PostToolUse": [send]})
    assert first == [send]
    assert hooks["PreToolUse"][0] is bash and hooks["PostToolUse"] == [send]
    wrapped = hooks["PreToolUse"][1]
    assert wrapped is not send and wrapped.timeout == 7 and send.hooks == [hook]
    assert await wrapped.hooks[0]({"tool_name": SEND}, "tc1", {}) == {}


async def test_the_clis_hook_timeout_leaves_time_for_the_host_hooks_asked_first(monkeypatch, make_input, workdir):
    (workdir / "a.txt").write_text("hi")
    hooks = {"PreToolUse": [host_matcher({}, [], timeout=40), HookMatcher(matcher=None, hooks=[
        host_matcher({}, []).hooks[0], host_matcher({}, []).hooks[0]])]}
    _, seen = await run_adapter(monkeypatch, make_input, workdir, [("tc1", {"path": "a.txt"}, True)],
                                query_timeout_seconds=90, options={"hooks": hooks})
    assert file_hook_matcher(seen["options"]).timeout == 90 + openbot_files.SEND_FILE_HOOK_MARGIN_SECONDS + 40 + 2 * 60


async def test_a_call_the_cli_goes_on_from_without_asking_the_hook_uploads_nothing(workdir, make_input, caplog):
    # A tool the CLI does not offer (a host's disallowed_tools or deny rule) is
    # answered "No such tool available" without any hook being asked.
    (workdir / "report.md").write_text("# Report")
    fake = FakeOpenBot()
    sender = FileSender(workdir, connection(fake), RUN)
    model_args = {"path": "report.md"}
    stream = aiter([
        stream_event({"type": "message_start", "message": {"id": "m1"}}),
        tool_start("tc1", SEND),
        json_delta(json.dumps(model_args)),
        AssistantMessage(content=[ToolUseBlock(id="tc1", name=SEND, input=model_args)], model="claude"),
        block_stop(),
        stream_event({"type": "message_stop"}),
        UserMessage(content=[ToolResultBlock(tool_use_id="tc1", content="No such tool available", is_error=True)]),
        stream_event({"type": "message_start", "message": {"id": "m2"}}),
        stream_event({"type": "content_block_start", "content_block": {"type": "text", "text": ""}}),
        stream_event({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Sorry."}}),
        block_stop(),
        stream_event({"type": "message_stop"}),
        ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=2,
                      session_id="native"),
    ])
    with caplog.at_level(logging.INFO, logger="ag_ui_claude_sdk.openbot_files"):
        events = [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
            stream, "th", "r", make_input(), {"send_file"}, file_sender=sender)]
    assert fake.requests == []
    assert tool_events(events, "tc1") == []  # neither the call nor its result
    assert await sender.refusal("tc1") == "The send_file call did not run, so nothing was sent."
    assert "did not reach the PreToolUse hook" in caplog.text
    # What the CLI sent after the call still arrives, in order.
    assert "".join(cast(Any, e).delta for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT) == "Sorry."
    assert events[-1].type != EventType.TOOL_CALL_RESULT


async def test_a_stream_that_fails_while_a_call_waits_for_its_hook_fails_the_run(workdir, make_input):
    (workdir / "report.md").write_text("# Report")
    sender = FileSender(workdir, connection(FakeOpenBot()), RUN)
    model_args = {"path": "report.md"}

    async def failing():
        yield AssistantMessage(content=[ToolUseBlock(id="tc1", name=SEND, input=model_args)], model="claude")
        raise RuntimeError("the CLI went away")

    with pytest.raises(RuntimeError, match="the CLI went away"):
        [e async for e in ClaudeAgentAdapter("t")._stream_claude_sdk(
            failing(), "th", "r", make_input(), {"send_file"}, file_sender=sender)]
    assert sender.is_refused("tc1")
