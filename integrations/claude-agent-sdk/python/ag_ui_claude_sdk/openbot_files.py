"""Files between a Claude agent's disk and the person, when OpenBot runs the agent.

OpenBot offers every Bot a ``send_file`` frontend tool. A Bot holding its own
callback token is also offered ``fileId`` there: the id of a file its harness
uploaded to ``POST /api/agent-tools/files``. The model cannot make that upload
(it holds neither the token nor the run's signed statement), so when the
adapter can, it does it: Claude is offered ``send_file`` with a ``path`` as
well, the adapter streams that file to OpenBot, and OpenBot's ``send_file`` is
sent ``{"fileId": ...}``.

The adapter can upload when all of these hold:

* OpenBot is configured: ``OPENBOT_URL`` (or ``OPENBOT_TOOL_URL`` without its
  ``/api/agent-tools/call``) and ``OPENBOT_AGENT_TOKEN``, or the matching
  constructor arguments;
* the run carries OpenBot's run assertion (``forwardedProps.openbotRun``);
* OpenBot's ``send_file`` is among this run's tools and declares a ``fileId``
  that surely takes OpenBot's string id (the offer OpenBot makes only to a
  Bot holding its own callback token; see ``_takes_a_string``), in a shape
  ``path`` can be added to;
* native child recovery is off (its child run lacks the send_file refusal
  hook).

Otherwise ``send_file`` is offered exactly as OpenBot declares it, and Claude
sends the contents as before.

A ``send_file`` call with ``path`` that cannot be sent never reaches OpenBot:
Claude gets the reason as a tool error in the same run, and the AG-UI client
sees no tool call. A call that was sent reaches the client with
``{"fileId": ...}`` in place of the model's arguments. The model's own
``tool_use`` stays as the model wrote it in the Claude transcript, so a resumed
run replays the call it actually made. Calls without ``path`` are forwarded as
the model made them (an empty or null ``path`` is dropped), and OpenBot
decides them; OpenBot still refuses a file it does not take (one over the size
limit for its kind, a picture it cannot show, a misnamed Office file).

With OpenBot configured and the run assertion present, Claude is also offered
``openbot_download_attachment``, which saves the bytes of a file on a message
of the run's conversation under the working directory.

The HTTP contract is pinned by ``tests/fixtures/openbot_files_contract.json``.
"""

from __future__ import annotations

import asyncio
import contextlib
import errno
import ipaddress
import json
import logging
import os
import re
import secrets
import stat
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote, unquote, urlsplit, urlunsplit
from urllib.request import getproxies

import httpx

logger = logging.getLogger(__name__)

SEND_FILE_TOOL_NAME = "send_file"
SEND_FILE_FULL_NAME = f"mcp__ag_ui__{SEND_FILE_TOOL_NAME}"
DOWNLOAD_TOOL_NAME = "openbot_download_attachment"
DOWNLOAD_FULL_NAME = f"mcp__ag_ui__{DOWNLOAD_TOOL_NAME}"

#: OpenBot's file route: ``POST`` uploads, ``GET <path>/<attachment id>`` downloads.
FILES_PATH = "/api/agent-tools/files"
#: The ``/call`` route ``OPENBOT_TOOL_URL`` names; the files route is beside it.
TOOL_CALL_PATH = "/api/agent-tools/call"
TOKEN_HEADER = "x-openbot-agent-token"
RUN_HEADER = "x-openbot-run"
FILE_NAME_HEADER = "x-openbot-file-name"
#: The forwarded prop that carries OpenBot's signed statement of the run.
RUN_ASSERTION_PROP = "openbotRun"

#: How long the run's PreToolUse hook waits for a file to be read and uploaded
#: before it refuses the call. A run's ``query_timeout_seconds`` shortens it:
#: the upload runs inside the run, so it counts toward that cap.
SEND_FILE_WAIT_SECONDS = 30 * 60.0
#: How much longer than that the CLI's own hook timeout is, so the CLI never
#: drops the adapter's answer.
SEND_FILE_HOOK_MARGIN_SECONDS = 60
#: The longest file name OpenBot keeps, in UTF-8 bytes. A longer name is cut
#: here, keeping its extension, so OpenBot never cuts it mid-name.
MAX_NAME_BYTES = 255
#: The largest attachment saved; a larger one is stopped and its partial file removed.
DOWNLOAD_LIMIT_BYTES = 1024 * 1024 * 1024

_CHUNK = 64 * 1024
#: The most of an upload OpenBot reads (its request body bound, 128 MiB). It
#: reads a proved agent's file larger than it takes to the end before its 413,
#: so httpx, which writes the whole body before it reads an answer, gets the
#: 413's detail. A larger body, and one larger than any file it takes from a
#: caller whose token and run it could not prove, is answered unread and the
#: connection closed: httpx, still writing, sees the connection end instead.
OPENBOT_READS_UP_TO_BYTES = 128 * 1024 * 1024
#: Below this, a body answered unread still fits in the socket buffers, so its
#: answer is read; only a larger upload's drop can be such an unread answer.
_EARLY_REFUSAL_BYTES = 2 * 1024 * 1024
_HTTP_TIMEOUT = httpx.Timeout(30.0, read=300.0, write=300.0)
# Keywords that can refuse a call with ``path`` other than through
# ``properties`` and ``required``. A send_file schema using any of them is
# offered unchanged: adding ``path`` could leave a schema that rejects it.
_PASS_THROUGH_KEYWORDS = ("anyOf", "oneOf", "allOf", "not", "if", "then", "else",
                          "dependentRequired", "dependentSchemas", "dependencies", "$ref",
                          "$dynamicRef", "propertyNames", "patternProperties",
                          "minProperties", "maxProperties", "enum", "const")
# Characters a file name never keeps: C0 and C1 controls, DEL, the Unicode
# line and paragraph separators, lone surrogates (JSON can carry them; UTF-8
# cannot encode them), and the marks, embeddings, overrides and isolates that
# reorder how the text around them reads (U+061C, U+200E, U+200F,
# U+202A-U+202E, U+2066-U+2069): ``invoice\u202efdp.exe`` would show as
# "invoiceexe.pdf". The same set OpenBot keeps out of a Bot's file name
# (``showableFileName``, its ``UNSHOWABLE`` rule for people's names). Other
# format characters stay: a joiner (U+200D) reorders nothing, and emoji are
# made of it.
_NAME_CONTROLS = re.compile(
    "[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")
# Unicode noncharacters (U+FDD0-U+FDEF, and the last two code points of
# every plane): OpenBot stores and serves them, but APFS refuses a file name
# holding one (EILSEQ), so a name saved here drops them.
_NONCHARACTERS = re.compile(
    "[\ufdd0-\ufdef" + "".join(f"{chr(plane << 16 | 0xFFFE)}{chr(plane << 16 | 0xFFFF)}" for plane in range(17)) + "]")
# What a name is trimmed of at either end (str.strip, linear time): Python's
# whitespace (str.isspace; none is above U+3000) and the byte order mark,
# which OpenBot's JavaScript trim() also drops.
_NAME_PADDING = "".join(char for char in map(chr, range(0x3001)) if char.isspace()) + "\ufeff"
#: OpenBot's attachment ids: anything else could name another endpoint (``..``, ``a/b``, ``a?x``).
_ATTACHMENT_ID = re.compile(r"[A-Za-z0-9_-]{1,200}")
#: Content-Disposition parameters: ``; key = token`` or ``; key = "quoted \\" string"``.
_DISPOSITION_PARAM = re.compile(r';\s*([^\s=;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)')

PATH_DESCRIPTION = (
    "A file on disk to send, relative to the working directory or an absolute path inside it. "
    "Use this for any file you wrote or have on disk."
)
#: Appended to OpenBot's own description, which says the upload is the
#: harness's to make; here the adapter is that harness.
SEND_FILE_DESCRIPTION_SUFFIX = (
    "\n\nIn this conversation you can also pass `path` instead of `content` or `fileId`: a file "
    "on disk, relative to the working directory or absolute inside it. That file is uploaded to "
    "OpenBot for you and sent by its fileId. Do not upload it yourself, and do not pass `content` "
    "or `fileId` together with `path`; `content` still never takes a path. Pass `name` only to "
    "send the file under a different name. What OpenBot takes is the same as for any other "
    "file: when it refuses one (over the size limit for its kind, a picture it cannot show, a "
    "misnamed Office file), the call fails with OpenBot's reason and nothing is sent."
)


class FileRefused(Exception):
    """A file the adapter will not send or save; the message is for the model."""


class UploadFailed(Exception):
    """OpenBot did not take an upload; the message is for the model."""


class ProxySettingsInvalid(Exception):
    """The environment's proxy settings cannot be read, so OpenBot cannot be reached."""


# ── settings ──

def _visible_ascii(value: str) -> bool:
    """Whether ``value`` can be sent as an HTTP header value as it is (no spaces, no controls)."""
    return bool(value) and all("\x21" <= ch <= "\x7e" for ch in value)


#: Where a URL's login or host starts: after ``http(s):`` and any slashes, or any scheme's ``//``.
_URL_START = re.compile(r"(?:https?:)?[/\\]*", re.IGNORECASE)
_ANY_URL_START = re.compile(r"(?:[a-z][a-z0-9+.\-]*:(?=[/\\]{2}))?[/\\]*", re.IGNORECASE)
#: An ``@`` as written, percent-encoded, or in a form Unicode normalises to it.
_AT = re.compile("@|%40|\uff20|\ufe6b")


def _shown_setting(value: str) -> str:
    """A URL (a setting, or where a redirect points) as a message or log line may show it.

    What may be a secret is replaced by ``***``: everything before the last
    ``@``, whatever it holds (a login with a ``/`` in it, say, does not parse
    as one), a query and a fragment. The URL may be malformed, so it is not
    parsed, and what could be read either way is hidden: all of it, when a
    ``?`` or ``#`` before the ``@`` may start a query or belong to a password;
    and what follows a host's ``:`` when that is no port.
    """
    ats = list(_AT.finditer(value))
    if ats:
        start = value[:match.end()] if (match := _URL_START.match(value)) else ""
        if re.search(r"[?#]", value[:ats[-1].start()]):
            return f"{start}***"
        value = f"{start}***@{value[ats[-1].end():]}"
    else:
        start = match.group() if (match := _ANY_URL_START.match(value)) else ""
        host, colon, port = re.split(r"[/\\?#]", value[len(start):], maxsplit=1)[0].partition(":")
        if colon and not host.startswith("[") and not re.fullmatch(r"[0-9]*", port):
            return f"{start}{host}:***"
    return re.sub(r"([?#]).+", r"\1***", value, count=1, flags=re.DOTALL)


def _base_url(url: str, setting: str, configured: str | None = None) -> str:
    """The OpenBot base URL ``url`` names, or ValueError naming ``setting`` and the
    value as configured (``configured``, when ``url`` was derived from it)."""
    try:
        parts = urlsplit(url)
        hostname = parts.hostname
    except ValueError:  # such as "Invalid IPv6 URL" for http://[::1
        raise ValueError(f"{setting} must be an http(s) URL such as https://openbot.example, "
                         f"not {_shown_setting(configured or url)!r}") from None
    problem = None
    if parts.scheme not in ("http", "https") or not hostname:
        problem = "must be an http(s) URL such as https://openbot.example"
    elif parts.username is not None or parts.password is not None:
        problem = "must not carry a user name or password"
    elif parts.query or parts.fragment or "?" in url or "#" in url:
        problem = "must not carry a query or fragment"
    else:
        try:
            _ = parts.port  # raises for a port out of range
        except ValueError:
            problem = "has an invalid port"
    if problem:
        raise ValueError(f"{setting} {problem}, not {_shown_setting(configured or url)!r}")
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", ""))


def _base_of_tool_url(tool_url: str) -> str:
    """OpenBot's base URL from the ``/call`` URL: that URL without ``/api/agent-tools/call``
    (and without any query or fragment), else its origin."""
    try:
        parts = urlsplit(tool_url)
    except ValueError:
        raise ValueError(f"OPENBOT_TOOL_URL must be an http(s) URL such as https://openbot.example{TOOL_CALL_PATH}, "
                         f"not {_shown_setting(tool_url)!r}") from None
    path = parts.path.rstrip("/")
    if path.endswith(TOOL_CALL_PATH):
        base_path = path[: -len(TOOL_CALL_PATH)]
    else:
        base_path = ""
        if path:
            logger.warning(
                "OPENBOT_TOOL_URL does not end in %s, so OpenBot's file route is taken to be at its origin "
                "(%s%s). Set OPENBOT_URL if OpenBot is served under a path.",
                TOOL_CALL_PATH,
                # Cut from the shown URL: a login with a "/" in it reaches past what parses as the origin.
                re.sub(r"^((?:[^/?#]*//)?[^/?#]*).*", r"\1", _shown_setting(tool_url), flags=re.DOTALL),
                FILES_PATH,
            )
    return urlunsplit((parts.scheme, parts.netloc, base_path, "", ""))


@dataclass(frozen=True)
class OpenBotConnection:
    """Where OpenBot is and the agent's callback token. ``transport`` is for tests.

    Frozen, and its ``repr`` leaves the token out, so a log line or a
    traceback showing it never shows the token.
    """

    url: str
    token: str = field(repr=False)
    transport: Optional[httpx.AsyncBaseTransport] = None

    @classmethod
    def from_settings(cls, url: Optional[str] = None, token: Optional[str] = None) -> Optional["OpenBotConnection"]:
        """The connection the arguments, else the environment, describe; None when file transfer is off.

        An argument left None is read from the environment; an empty one is
        no value, and the environment is not read for it. A malformed
        ``openbot_url``, ``OPENBOT_URL`` or token raises ValueError, so a bad
        setting fails when the adapter is constructed instead of on every
        call. ``OPENBOT_TOOL_URL`` is only a fallback for the URL, and is set
        for OpenBot's ``/call`` route too: it is used, and checked, only once
        a token is set; without one it is ignored. An error names the value
        as configured, with what may be a secret in it (anything before an
        ``@``, a query, a fragment) shown as ``***``.
        """
        url_setting = "openbot_url"
        if url is None:
            url, url_setting = os.environ.get("OPENBOT_URL"), "OPENBOT_URL"
            if not (url and url.strip()):
                url, url_setting = os.environ.get("OPENBOT_TOOL_URL"), "OPENBOT_TOOL_URL"
        token_setting = "openbot_agent_token"
        if token is None:
            token, token_setting = os.environ.get("OPENBOT_AGENT_TOKEN"), "OPENBOT_AGENT_TOKEN"
        url = url.strip() if url and url.strip() else None
        token = token.strip() if token and token.strip() else None
        if url_setting == "OPENBOT_TOOL_URL" and url:
            url = _base_url(_base_of_tool_url(url), url_setting, url) if token else None
        elif url:
            url = _base_url(url, url_setting)
        if token and not _visible_ascii(token):
            raise ValueError(f"{token_setting} must be printable ASCII without spaces")
        if not url and not token:
            return None
        if not url or not token:
            logger.warning(
                "OpenBot file transfer is off: only %s is set. Set OPENBOT_URL (or OPENBOT_TOOL_URL) and "
                "OPENBOT_AGENT_TOKEN, or openbot_url and openbot_agent_token, to turn it on.",
                url_setting if url else token_setting,
            )
            return None
        return cls(url=url, token=token)

    def client(self) -> httpx.AsyncClient:
        """An HTTP client for OpenBot; ProxySettingsInvalid when httpx cannot read the environment's proxy settings."""
        try:
            return httpx.AsyncClient(base_url=self.url, transport=self.transport, timeout=_HTTP_TIMEOUT,
                                     follow_redirects=False)
        except (httpx.InvalidURL, ValueError):
            # httpx reads HTTP(S)_PROXY, ALL_PROXY and NO_PROXY here, and some
            # spellings it cannot parse raise InvalidURL (a proxy scheme it
            # does not know raises ValueError).
            pass
        # A bracketed IPv6 address in NO_PROXY ([::1], as curl takes it) is
        # read as the address; anything else still unreadable is refused.
        # httpx's text quotes part of the setting, which may hold a proxy login
        # (a "/" in the password reads as a port), so it is not shown. This is
        # outside the ``except`` blocks so that no error raised here carries it.
        try:
            mounts = _proxy_mounts_unbracketed() if self.transport is None else None
            if mounts is not None:
                return httpx.AsyncClient(base_url=self.url, transport=httpx.AsyncHTTPTransport(), mounts=mounts,
                                         timeout=_HTTP_TIMEOUT, follow_redirects=False)
        except (httpx.InvalidURL, ValueError):
            pass
        raise ProxySettingsInvalid(
            "the proxy settings in the environment could not be read; check "
            "NO_PROXY, HTTP_PROXY, HTTPS_PROXY and ALL_PROXY"
        )

    def headers(self, run_assertion: str) -> dict[str, str]:
        return {TOKEN_HEADER: self.token, RUN_HEADER: run_assertion}


def _proxy_mounts_unbracketed() -> dict[str, httpx.AsyncBaseTransport | None] | None:
    """The environment's proxies as httpx reads them, but with a bracketed IPv6 address in NO_PROXY
    (``[::1]``) read as the address; None when NO_PROXY has no such entry (nothing to put right).

    Mirrors ``httpx._utils.get_environment_proxies`` (httpx 0.28), which takes
    ``::1`` but builds an unparseable pattern from ``[::1]``.
    """
    proxy_info = getproxies()
    given = [host.strip() for host in proxy_info.get("no", "").split(",")]
    hosts = [host[1:-1] if host.startswith("[") and host.endswith("]") else host for host in given]
    if hosts == given:
        return None
    if "*" in hosts:
        return {}
    mounts: dict[str, httpx.AsyncBaseTransport | None] = {}
    for scheme in ("http", "https", "all"):
        if proxy := proxy_info.get(scheme):
            mounts[f"{scheme}://"] = httpx.AsyncHTTPTransport(proxy=proxy if "://" in proxy else f"http://{proxy}")
    for host in filter(None, hosts):
        address = host.split("/")[0]
        if "://" in host:
            mounts[host] = None
        elif _is_ip(ipaddress.IPv4Address, address) or host.lower() == "localhost":
            mounts[f"all://{host}"] = None
        elif _is_ip(ipaddress.IPv6Address, address):
            mounts[f"all://[{host}]"] = None
        else:
            mounts[f"all://*{host}"] = None
    return mounts


def _is_ip(kind: Any, text: str) -> bool:
    try:
        kind(text)
    except ValueError:
        return False
    return True


def run_assertion_of(input_data: Any) -> Optional[str]:
    """The run's ``openbotRun``, read from this request's forwarded props; None when absent or unusable.

    Unusable means anything but a string that can be sent as a header value
    as it is (printable ASCII, no spaces): a different value could only fail
    every upload and download with an opaque error.
    """
    props = getattr(input_data, "forwarded_props", None)
    value = props.get(RUN_ASSERTION_PROP) if isinstance(props, dict) else None
    if isinstance(value, str) and _visible_ascii(value):
        return value
    return None


def run_assertion_problem(input_data: Any) -> Optional[str]:
    """Why this request's ``openbotRun`` is not used, for the run's log; None when it is."""
    props = getattr(input_data, "forwarded_props", None)
    value = props.get(RUN_ASSERTION_PROP) if isinstance(props, dict) else None
    if value is None or value == "":
        return f"this run carries no forwardedProps.{RUN_ASSERTION_PROP}"
    if run_assertion_of(input_data) is None:
        if not isinstance(value, str):
            return (f"forwardedProps.{RUN_ASSERTION_PROP} is not a string of printable ASCII without spaces "
                    f"(got {type(value).__name__})")
        # Never the value itself: it is a credential for the run.
        wrong = ("contains a space" if " " in value
                 else "contains a character that is not printable ASCII (a control, or beyond ASCII)")
        return f"forwardedProps.{RUN_ASSERTION_PROP} {wrong} (length {len(value)}), so it cannot be sent as a header"
    return None


# ── the send_file definition offered to Claude ──

def _tool_field(tool_def: Any, key: str, default: Any = None) -> Any:
    if isinstance(tool_def, dict):
        return tool_def.get(key, default)
    return getattr(tool_def, key, default)


#: A fileId as OpenBot gives one (a UUID), to check a ``fileId`` schema against.
_SAMPLE_FILE_ID = "0b7c6a52-3f7e-4a52-9d0e-6a1f2b3c4d5e"
#: ``fileId`` schema keywords that only describe; they refuse nothing.
_ANNOTATIONS = frozenset(("title", "description", "$comment", "examples", "default", "deprecated",
                          "readOnly", "writeOnly", "$schema", "$id", "$anchor"))


def _length_bound(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _takes_a_string(schema: Any) -> bool:
    """Whether a property's schema surely takes OpenBot's string id (a UUID).

    ``true`` does. An object does only when each of its keywords is one read
    here and lets a UUID through: a ``type`` allowing strings, a
    ``minLength``/``maxLength`` its 36 characters fit, ``format: uuid``, or a
    keyword that only describes. Any other keyword (``enum``, ``const``,
    ``not``, ``anyOf``, ``$ref``, ``pattern``...) could refuse the id, so such
    a ``fileId`` counts as taking none, as ``fileId: false`` does, and
    ``send_file`` is offered unchanged. A ``pattern`` is never run: it comes
    from the client, and a pattern that backtracks without end would hold the
    event loop every thread shares (and JSON Schema patterns are ECMA-262, not
    Python's ``re``).
    """
    if schema is True:
        return True
    if not isinstance(schema, dict):
        return False  # absent, `false` (takes nothing), or not a schema
    for key, value in schema.items():
        if key in _ANNOTATIONS:
            continue
        if key == "type":
            takes = value == "string" or (isinstance(value, list) and "string" in value)
        elif key == "minLength":
            bound = _length_bound(value)
            takes = bound is not None and bound <= len(_SAMPLE_FILE_ID)
        elif key == "maxLength":
            bound = _length_bound(value)
            takes = bound is not None and bound >= len(_SAMPLE_FILE_ID)
        elif key == "format":
            takes = value == "uuid"
        else:
            takes = False
        if not takes:
            return False
    return True


def _send_file_properties(tool_def: Any) -> Optional[dict]:
    """The properties of an OpenBot ``send_file`` offering ``fileId`` that ``path`` can safely be added to, else None."""
    if _tool_field(tool_def, "name") != SEND_FILE_TOOL_NAME:
        return None
    parameters = _tool_field(tool_def, "parameters")
    if not isinstance(parameters, dict) or parameters.get("type", "object") != "object":
        return None
    properties = parameters.get("properties")
    if not isinstance(properties, dict) or "path" in properties or not _takes_a_string(properties.get("fileId")):
        return None
    required = parameters.get("required", [])
    if not isinstance(required, list) or "path" in required:
        return None
    if any(key in parameters for key in _PASS_THROUGH_KEYWORDS):
        return None
    return properties


def offers_file_id(tool_def: Any) -> bool:
    """OpenBot's ``send_file`` offering ``fileId``, in a shape ``path`` can be added to.

    Any other shape, including a malformed definition that raises while it is
    read, is False: the tool is then offered to Claude exactly as the client
    sent it.
    """
    try:
        return _send_file_properties(tool_def) is not None
    except Exception:  # never let an odd tool definition fail the run
        logger.exception("Could not read the send_file tool definition; offering it unchanged")
        return False


def send_file_tool_def(tool_def: Any) -> Any:
    """OpenBot's ``send_file`` with ``path`` added, and neither ``content`` nor ``fileId`` required.

    Returns a copy of ``tool_def`` of the same kind (an ``ag_ui`` ``Tool`` or a
    dict), so its metadata and any extra fields are kept.
    """
    parameters = dict(_tool_field(tool_def, "parameters"))
    properties = dict(parameters["properties"])
    # Null too: a null or empty path is dropped and the call goes ahead, so a
    # CLI that checks input against this schema must not refuse it first.
    properties["path"] = {"type": ["string", "null"], "description": PATH_DESCRIPTION}
    parameters["properties"] = properties
    if "required" in parameters:
        parameters["required"] = [key for key in parameters["required"] if key not in ("content", "fileId")]
    parameters.setdefault("type", "object")
    description = (_tool_field(tool_def, "description") or "") + SEND_FILE_DESCRIPTION_SUFFIX
    if isinstance(tool_def, dict):
        return {**tool_def, "description": description, "parameters": parameters}
    return tool_def.model_copy(update={"description": description, "parameters": parameters})


# ── paths ──

def _path_of_fd(fd: int) -> Optional[Path]:
    """Where an open file or directory really is, from the kernel.

    None where the platform gives no answer (no ``/proc``). On macOS
    ``F_GETPATH`` raises OSError instead, which refuses the send or download.
    A file deleted after it was opened still has a path inside the working
    directory (macOS keeps its old path; Linux adds `` (deleted)`` to its last
    part), so ``_open_inside`` checks its link count instead.
    """
    if sys.platform == "darwin":
        import fcntl
        raw = fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024))
        return Path(os.fsdecode(raw.split(b"\0", 1)[0]))
    link = f"/proc/self/fd/{fd}"
    if os.path.islink(link):
        return Path(os.readlink(link))
    return None


def _workdir(cwd: Any) -> Path:
    """The working directory, symlinks resolved, spelled as the file system spells it.

    On a case-insensitive macOS volume ``resolve`` keeps the case it was given,
    while the kernel reports an open file's path in the case on disk; both are
    compared, so the root is read back from the kernel too.
    """
    root = Path(cwd or os.getcwd()).resolve()
    if sys.platform == "darwin":
        try:
            fd = os.open(root, os.O_RDONLY)
        except OSError as error:
            # Then a file's path, read from the kernel in the case on disk, may
            # not match this spelling, and files inside are refused as outside.
            logger.warning("Could not open the working directory %s to read its on-disk spelling (%s); files "
                           "in it may be refused as outside it", root, _error_text(error))
            return root
        try:
            return _path_of_fd(fd) or root
        finally:
            os.close(fd)
    return root


def _inside(path: Path, root: Path) -> bool:
    """Whether ``path`` is ``root`` or under it. On macOS letter case is not compared.

    Only a first check: what is opened is checked again by the kernel's own
    spelling of both paths (``_open_inside``, ``_make_dir_inside``).
    """
    if path == root or path.is_relative_to(root):
        return True
    return sys.platform == "darwin" and Path(str(path).casefold()).is_relative_to(Path(str(root).casefold()))


def resolve_inside(cwd: Any, given: str) -> Path:
    """``given`` resolved (symlinks followed) and required to stay under ``cwd``."""
    root = _workdir(cwd)
    candidate = Path(given).expanduser()
    if not candidate.is_absolute():
        candidate = root / candidate
    resolved = candidate.resolve()
    if not _inside(resolved, root):
        raise FileRefused(
            f"{given} is outside the working directory ({root}). Only files inside it can be sent. Nothing was sent."
        )
    return resolved


def _readable_file(cwd: Any, given: str) -> Path:
    path = resolve_inside(cwd, given)
    if not path.exists():
        raise FileRefused(f"There is no file at {given}. Nothing was sent.")
    if path.is_dir():
        raise FileRefused(
            f"{given} is a directory, not a file. Send one file at a time, or archive the directory "
            "(for example as a .zip) and send the archive. Nothing was sent."
        )
    if not path.is_file():
        raise FileRefused(f"{given} is not a regular file. Nothing was sent.")
    return path


def _open_inside(cwd: Any, given: str) -> tuple[int, int]:
    """Open the file at ``given`` for reading, proven to be inside ``cwd``. Returns (fd, size).

    The path was checked before; the file is opened without following a
    symlink in its last part, and the opened file's own location is checked
    again, so a file or directory swapped for a symlink after the check is
    refused rather than read. A hard-linked file the kernel names by a link
    outside ``cwd`` is still accepted when the name checked, in a directory
    inside ``cwd``, is that same file. A file deleted once opened (no link
    left) is refused.
    """
    path = _readable_file(cwd, given)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise FileRefused(f"{given} changed into a symbolic link while it was being opened. Nothing was sent.") from error
        raise FileRefused(f"{given} could not be opened: {error.strerror}. Nothing was sent.") from error
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise FileRefused(f"{given} is not a regular file. Nothing was sent.")
        if info.st_nlink == 0:
            raise FileRefused(f"{given} was deleted while it was being opened. Nothing was sent.")
        root = _workdir(cwd)
        real = _path_of_fd(fd)
        if real is None:  # no kernel answer: the opened file must be the one checked
            checked = os.stat(path, follow_symlinks=False)
            inside = (checked.st_dev, checked.st_ino) == (info.st_dev, info.st_ino)
        else:
            inside = real.is_relative_to(root)
            if not inside and info.st_nlink > 1:
                # macOS names any one of a file's hard links: the one named may
                # be outside while the file checked is inside.
                inside = _linked_inside(path, info, root)
        if not inside:
            raise FileRefused(
                f"{given} turned out to be outside the working directory ({root}) once opened. "
                "Only files inside it can be sent. Nothing was sent."
            )
        return fd, info.st_size
    except BaseException:
        os.close(fd)
        raise


def _linked_inside(path: Path, info: os.stat_result, root: Path) -> bool:
    """Whether the opened file (``info``) is the one named ``path`` in a directory the kernel places under ``root``.

    Directories have one name each, so the kernel's path of the directory is
    reliable where a hard-linked file's is not. An OSError while checking is
    raised, not answered False: the file is then refused for that error, not
    called outside the working directory.
    """
    if os.stat not in os.supports_dir_fd:
        return False
    parent = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        real_parent = _path_of_fd(parent)
        if real_parent is None or not real_parent.is_relative_to(root):
            return False
        named = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        return (named.st_dev, named.st_ino) == (info.st_dev, info.st_ino)
    finally:
        os.close(parent)


class _ThreadFd:
    """A file descriptor read or written in a worker thread, closed only once no thread uses it.

    Cancelling an ``await`` on ``asyncio.to_thread`` does not stop the thread.
    Closing the descriptor then would let the number be reused by another open
    while the thread still reads or writes it, so the close waits for the
    thread's call to return.
    """

    def __init__(self, fd: int):
        self.fd = fd
        self._busy: Optional[asyncio.Future] = None
        self._closed = False

    async def _run(self, call, *args):
        self._busy = asyncio.ensure_future(asyncio.to_thread(call, self.fd, *args))
        return await asyncio.shield(self._busy)

    async def read(self, size: int) -> bytes:
        return await self._run(os.read, size)

    async def write_all(self, data: bytes) -> None:
        await self._run(_write_all, data)

    async def aclose(self) -> None:
        """Close once the thread's call has returned, waiting for it (even if cancelled meanwhile).

        For cleanup that must come after the close, such as removing the file
        (Windows cannot remove a file that is still open).
        """
        busy = self._busy
        if not self._closed and busy is not None and not busy.done():
            try:
                await asyncio.wait({busy})
            except asyncio.CancelledError:
                self.close()  # closed once the call returns
                raise
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        busy = self._busy
        if busy is not None and not busy.done():
            def close_when_done(done: asyncio.Future) -> None:
                # Closed while the call still ran: whoever awaited it was
                # cancelled, so nobody else sees its error.
                if not done.cancelled() and (error := done.exception()) is not None:
                    logger.warning("A file read or write still running when it was given up on failed: %s",
                                   _error_text(error))
                _close_quietly(self.fd)
            busy.add_done_callback(close_when_done)
        else:
            os.close(self.fd)


def _close_quietly(fd: int) -> None:
    """Close ``fd`` from a callback, where an error would only reach the loop's handler; log it instead."""
    try:
        os.close(fd)
    except OSError as error:
        logger.warning("Could not close file descriptor %d: %s", fd, error)


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


async def _open_in_thread(call, *args):
    """``call(*args)`` in a worker thread returning ``(fd, ...)``; a result that arrives after a cancel has its fd closed.

    Nothing else the call made is undone: for calls that make files or
    directories, use :func:`_in_thread_undone_if_cancelled`.
    """
    opening = asyncio.ensure_future(asyncio.to_thread(call, *args))
    try:
        return await asyncio.shield(opening)
    except asyncio.CancelledError:
        def close_late(done: asyncio.Future) -> None:
            if done.cancelled():
                return
            if (error := done.exception()) is not None:
                logger.warning("Opening a file given up on (cancelled) failed: %s", _error_text(error))
            elif done.result()[0] is not None:
                _close_quietly(done.result()[0])
        opening.add_done_callback(close_late)
        raise


# ── names ──

def _cut(text: str, room: int) -> str:
    """``text`` cut to at most ``room`` UTF-8 bytes, never inside a character, trimmed at its end."""
    return text.encode("utf-8")[:room].decode("utf-8", errors="ignore").strip(_NAME_PADDING)


def _fit_with(name: str, suffix: str = "") -> str:
    """``name`` with ``suffix`` before its extension, cut before both to fit :data:`MAX_NAME_BYTES` bytes.

    When the extension leaves no room for any of the stem (a stem cut to
    nothing would leave a hidden ``.ext`` file), the whole name is cut instead.
    """
    room_for_name = MAX_NAME_BYTES - len(suffix.encode("utf-8"))
    stem, extension = os.path.splitext(name)
    room = room_for_name - len(extension.encode("utf-8"))
    cut = _cut(stem, room) if stem and room >= 1 else ""
    if not cut:
        return _cut(name, room_for_name) + suffix
    return cut + suffix + extension


def _fit_name(name: str) -> str:
    """``name`` within :data:`MAX_NAME_BYTES` UTF-8 bytes, cut before its extension when it is longer."""
    if len(name.encode("utf-8")) <= MAX_NAME_BYTES:
        return name
    return _fit_with(name)


def _without_controls(text: str) -> str:
    """``text`` without control characters, lone surrogates or reordering marks (see ``_NAME_CONTROLS``)."""
    return _NAME_CONTROLS.sub("", text)


def _plain_name(name: str, *, separators: str) -> str:
    """The last part of ``name`` after any of ``separators``, without control characters or reordering marks;
    "" when nothing usable is left."""
    last = re.split(f"[{re.escape(separators)}]", name)[-1]
    last = _without_controls(last).strip(_NAME_PADDING)
    return _fit_name(last) if last not in ("", ".", "..") else ""


def upload_name(given: Any, path: str) -> str:
    """The name an upload is sent under: ``given``, else the file's own name.

    Made what OpenBot keeps: the last part after ``/`` or ``\\``, no control
    characters, reordering marks or lone surrogates, trimmed as OpenBot trims it (a name left
    empty is not used), at most 255 bytes with its extension kept.
    """
    name = _plain_name(given, separators="/\\") if isinstance(given, str) else ""
    own = name or _plain_name(Path(path).name, separators="/\\") or "file"
    if not name and isinstance(given, str) and given:
        logger.info("send_file by path: the name %r has no usable characters, so %s is sent under %s",
                    given, path, own)
    return own


# ── OpenBot's answers ──

def _problem(response: httpx.Response) -> dict:
    try:
        body = response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _refusal_text(response: httpx.Response, *, nothing: str) -> str:
    """OpenBot's refusal for the model: the problem's ``detail``, never the whole problem object.

    A problem (RFC 9457) carries request and trace ids the model has no use
    for; ``detail`` is written for the person. Other bodies fall back to their
    ``title``, ``error`` or ``message``, then, for a JSON or plain-text body,
    its first 200 characters (for a JSON body with none of these, that is the
    raw JSON), else the status's reason phrase: an HTML error page from a
    proxy in front of OpenBot is markup the model cannot act on. A 502, 503 or
    504 (OpenBot, or a proxy, could not answer for now) may work if tried again.
    """
    problem = _problem(response)
    detail = next((value.strip() for key in ("detail", "title", "error", "message")
                   if isinstance(value := problem.get(key), str) and value.strip()), "")
    if not detail:
        media_type = response.headers.get("content-type", "").partition(";")[0].strip().lower()
        if media_type == "text/plain" or media_type == "application/json" or media_type.endswith("+json"):
            detail = response.text.strip()[:200]
        detail = detail or response.reason_phrase or "no reason given"
    text = f"OpenBot answered {response.status_code}: {detail}"
    if not text.endswith((".", "!", "?")):
        text += "."
    if problem.get("retryable") is True or response.status_code in (502, 503, 504):
        text += " It may work if you try again."
    if "Nothing was" not in detail:
        text += f" Nothing was {nothing}."
    return text


def _error_text(error: BaseException) -> str:
    return str(error) or type(error).__name__


def _connection_failure(error: httpx.TransportError, *, whole_file_sent: bool, size: int = 0) -> str:
    """Why an upload got no answer, for the model; never empty.

    OpenBot reads a proved agent's file that is too large to the end before
    its 413, so that answer arrives with its detail. It answers unread, and
    closes the connection, only an upload over
    :data:`OPENBOT_READS_UP_TO_BYTES` and a file larger than any it takes from
    a caller whose callback token or run it could not prove; httpx, still
    writing such a body of :data:`_EARLY_REFUSAL_BYTES` or more, sees the
    connection end, not the 413. So only a connection that ended before the
    whole of such a file was sent is put down to those causes: a file over
    what OpenBot reads is said to be over its size limit, and a smaller large
    one may have been refused unproved. A small file, or one sent in full, is
    not blamed on either.
    """
    reason = _error_text(error)
    if isinstance(error, httpx.ConnectError):
        return f"The file could not be sent: OpenBot could not be reached ({reason}). Nothing was sent."
    if isinstance(error, httpx.ConnectTimeout):
        return f"The file could not be sent: OpenBot could not be reached in time ({reason}). Nothing was sent."
    if isinstance(error, httpx.PoolTimeout):
        return (f"The file could not be sent: no connection to OpenBot came free in time ({reason}). "
                "Nothing was sent.")
    if isinstance(error, httpx.WriteTimeout):
        return (f"The file could not be sent: the upload to OpenBot stalled while the file was being sent "
                f"({reason}). Nothing was sent.")
    if isinstance(error, httpx.TimeoutException):
        return f"The file could not be sent: OpenBot did not answer in time ({reason}). Nothing was sent."
    if whole_file_sent:
        return (
            f"The file could not be sent: the connection to OpenBot ended after the whole file was sent, "
            f"before OpenBot answered ({reason}). Nothing was sent."
        )
    if size > OPENBOT_READS_UP_TO_BYTES:
        return (
            f"The file could not be sent: OpenBot ended the upload before answering ({reason}). The file "
            f"({size} bytes) is larger than the 128 MB OpenBot reads of any upload, so it is over OpenBot's "
            "size limit. Nothing was sent."
        )
    if size >= _EARLY_REFUSAL_BYTES:
        return (
            f"The file could not be sent: OpenBot ended the upload before answering ({reason}). OpenBot does "
            "that, without reading the file, to a file larger than any it takes when it could not prove this "
            "agent's callback token or run; otherwise the connection was cut. Nothing was sent."
        )
    return (
        f"The file could not be sent: the connection to OpenBot ended while the file was being sent, "
        f"before OpenBot answered ({reason}). Nothing was sent."
    )


# ── send_file by path ──

#: What the stream consumer passes ``FileSender.prepare`` for arguments that were not valid JSON.
UNREADABLE_ARGUMENTS = object()
#: The send_file arguments a call with ``path`` may carry. ``content`` and
#: ``fileId`` only when empty; ``encoding`` is not used (OpenBot ignores it
#: beside a fileId). Any other argument given is refused, never dropped unseen:
#: as OpenBot reads it, only null is absent, so an empty string is given.
_TAKEN_WITH_PATH = frozenset(("path", "name", "content", "fileId", "encoding"))


class FileSender:
    """One run's handling of OpenBot ``send_file`` calls with ``path``.

    A call that :meth:`uploads` (it names a path) is decided by the run's
    PreToolUse hook (:meth:`answer_hook`), which the CLI calls only for a call
    it will run, and which the adapter calls only once the host's own
    PreToolUse hooks let the call go ahead: so the file is uploaded only for a
    call the host's hooks and permission rules allow. Any other call is
    decided by the stream consumer (:meth:`prepare`), as nothing leaves for it,
    unless the host has hooks for it (:attr:`host_hooks_first`): they may stop
    it or rewrite its input, so the PreToolUse hook decides it too.
    The stream consumer forwards what was decided (:meth:`forwarded`; nothing,
    for a refused call), and a call the CLI moved on from without asking the
    hook is refused (:meth:`not_run`). A file that could not be sent comes back
    to the model as a tool error in the same run. Once a call is refused it
    stays refused: a file still uploading when the hook stops waiting, when the
    run reaches its deadline or when the run ends (:meth:`close`) is cancelled
    and never forwarded.
    """

    def __init__(self, cwd: Any, connection: OpenBotConnection, run_assertion: str,
                 *, wait_seconds: float = SEND_FILE_WAIT_SECONDS):
        self.cwd = cwd
        self.connection = connection
        self.run_assertion = run_assertion
        self.wait_seconds = wait_seconds
        self._outcomes: dict[str, asyncio.Future] = {}
        self._work: dict[str, asyncio.Task] = {}
        self._forwarded: dict[str, Any] = {}
        self._refused: set[str] = set()
        self._closed: Optional[str] = None
        #: Whether the run's PreToolUse hook asks hooks of the host's about every send_file call first.
        self.host_hooks_first = False
        # The hook's prepare() of each call, kept until it ends.
        self._answering: dict[str, asyncio.Task] = {}

    def is_refused(self, tool_use_id: Any) -> bool:
        """Whether this call was refused (its file was not sent)."""
        return tool_use_id in self._refused

    def uploads(self, args: Any) -> bool:
        """Whether deciding a call with these arguments uploads a file: it names a path."""
        return isinstance(args, dict) and isinstance(args.get("path"), str) and args["path"] != ""

    def waits_for_hook(self, args: Any) -> bool:
        """Whether only the run's PreToolUse hook (:meth:`answer_hook`) decides a call with these arguments.

        It does when the call uploads a file, and when the host's own hooks are
        asked first. Arguments that are not valid JSON are refused either way.
        """
        return self.uploads(args) or (self.host_hooks_first and args is not UNREADABLE_ARGUMENTS)

    def decided(self, tool_use_id: str) -> asyncio.Future:
        """The future that is done once the call is decided (its result: the refusal, or None)."""
        return self._future(tool_use_id)

    def forwarded(self, tool_use_id: str) -> Optional[Any]:
        """The arguments forwarded for a decided call, or None when it was refused (or is undecided)."""
        if tool_use_id in self._refused or not self._future(tool_use_id).done():
            return None
        return self._forwarded.get(tool_use_id)

    def not_run(self, tool_use_id: str) -> None:
        """Refuse a call the CLI went on from without asking the PreToolUse hook (so nothing was uploaded)."""
        if self._settle(tool_use_id, "The send_file call did not run, so nothing was sent.") is not None:
            logger.info("send_file %s did not reach the PreToolUse hook; nothing was uploaded", tool_use_id)

    def refuse(self, tool_use_id: str, reason: str) -> None:
        """Refuse a call before anything is uploaded for it (a host's PreToolUse hook blocked it)."""
        self._settle(tool_use_id, reason)

    async def answer_hook(self, tool_use_id: str, args: Any, timeout: Optional[float] = None) -> Optional[str]:
        """The PreToolUse hook's part: decide the call (uploading its file) and say why it was refused, if it was.

        Called once the host's own PreToolUse hooks let the call go ahead.
        Waits as :meth:`refusal` does.
        """
        if not self._future(tool_use_id).done() and tool_use_id not in self._answering:
            answering = asyncio.ensure_future(self.prepare(tool_use_id, args))
            self._answering[tool_use_id] = answering
            answering.add_done_callback(lambda _: self._answering.pop(tool_use_id, None))
        return await self.refusal(tool_use_id, timeout)

    def _future(self, tool_use_id: str) -> asyncio.Future:
        future = self._outcomes.get(tool_use_id)
        if future is None:
            future = asyncio.get_running_loop().create_future()
            self._outcomes[tool_use_id] = future
            if self._closed is not None:
                future.set_result(self._closed)
                self._refused.add(tool_use_id)
        return future

    def close(self, reason: str) -> None:
        """Refuse, for ``reason``, every call not decided yet and any asked about later; cancel their uploads.

        For the run's deadline and its end: nothing is uploaded or forwarded
        after them, and a hook still waiting is answered at once.
        """
        if self._closed is None:
            self._closed = reason
        for tool_use_id in list(self._outcomes):
            self._settle(tool_use_id, reason)
        for work in list(self._work.values()):
            work.cancel()

    def _settle(self, tool_use_id: str, reason: Optional[str]) -> Optional[str]:
        """Decide the call once; returns the decision that stands (a reason, or None to go ahead)."""
        future = self._future(tool_use_id)
        if not future.done():
            future.set_result(reason)
            if reason is not None:
                self._refused.add(tool_use_id)
        return future.result()

    async def prepare(self, tool_use_id: str, args: Any) -> Optional[Any]:
        """The arguments to forward to OpenBot, or None when the call is refused.

        A call naming a path has its file uploaded here, so for such a call
        only the PreToolUse hook calls it (through :meth:`answer_hook`). Asked
        again for a call already decided, it answers the same: the forwarded
        arguments, or None.
        """
        if self._future(tool_use_id).done():
            return None if tool_use_id in self._refused else self._forwarded.get(tool_use_id, args)
        work = asyncio.ensure_future(self._forward(args))
        self._work[tool_use_id] = work
        try:
            forwarded = await work
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current and current.cancelling():
                # The run itself is cancelled (the upload with it): the CLI's
                # hook must not wait out the whole upload wait for an answer.
                self._settle(tool_use_id, "The run ended before the file was sent. Nothing was sent.")
                raise
            if tool_use_id in self._refused:
                return None
            raise
        except (FileRefused, UploadFailed) as refused:
            if isinstance(refused, UploadFailed):
                logger.warning("send_file %s: %s", tool_use_id, refused)
            else:
                logger.info("send_file %s refused: %s", tool_use_id, refused)
            self._settle(tool_use_id, str(refused))
            return None
        except (httpx.HTTPError, OSError) as error:
            logger.warning("send_file %s failed: %s", tool_use_id, _error_text(error))
            self._settle(tool_use_id, f"The file could not be sent: {_error_text(error)}. Nothing was sent.")
            return None
        except Exception as error:  # a fault of the adapter's own: still refused, never forwarded
            logger.exception("send_file %s failed", tool_use_id)
            self._settle(tool_use_id, f"The file could not be sent: {_error_text(error)}. Nothing was sent.")
            return None
        finally:
            self._work.pop(tool_use_id, None)
        if self._settle(tool_use_id, None) is not None:
            if isinstance(forwarded, dict) and "fileId" in forwarded and forwarded is not args:
                logger.warning("send_file %s: the upload finished after the call was refused; OpenBot keeps "
                               "file %s unsent until it expires", tool_use_id, forwarded["fileId"])
            return None
        self._forwarded[tool_use_id] = forwarded
        return forwarded

    async def refusal(self, tool_use_id: str, timeout: Optional[float] = None) -> Optional[str]:
        """Why this call was refused (None when it goes ahead), once :meth:`prepare` decided.

        Waits up to ``timeout`` (default: ``wait_seconds``). A call not decided
        by then is refused, and its upload is cancelled.
        """
        timeout = self.wait_seconds if timeout is None else timeout
        future = self._future(tool_use_id)
        try:
            return await asyncio.wait_for(asyncio.shield(future), timeout)
        except asyncio.TimeoutError:
            reason = self._settle(
                tool_use_id, f"The file was not ready to send within {timeout:g} seconds. Nothing was sent.")
            work = self._work.get(tool_use_id)
            if reason is not None and work is not None:
                work.cancel()
            return reason

    async def _forward(self, args: Any) -> Any:
        if args is UNREADABLE_ARGUMENTS:
            raise FileRefused("The send_file arguments were not valid JSON, so they could not be read. Nothing was sent.")
        if not isinstance(args, dict):
            raise FileRefused("send_file arguments must be an object. Nothing was sent.")
        path = args.get("path")
        if path is None or path == "":
            # No file on disk: OpenBot decides the call as the model made it.
            return {key: value for key, value in args.items() if key != "path"} if "path" in args else args
        if not isinstance(path, str):
            raise FileRefused("`path` must be a string. Nothing was sent.")
        for other in ("content", "fileId"):
            value = args.get(other)
            # OpenBot trims a fileId, so a blank one is none there; blank content is still contents.
            if value not in (None, "") and not (other == "fileId" and isinstance(value, str) and not value.strip()):
                raise FileRefused(f"Give either `path` or `{other}`, not both. Nothing was sent.")
        others = sorted(key for key, value in args.items() if key not in _TAKEN_WITH_PATH and value is not None)
        if others:
            logger.info("send_file by path refused: it was also given %s", ", ".join(others))
            listed = ", ".join(f"`{key}`" for key in others)
            raise FileRefused(
                f"send_file with `path` sends the file under its own name (or `name`) and takes nothing else, "
                f"so {listed} would be lost. Call it again without {listed}. Nothing was sent.")
        if args.get("encoding") not in (None, ""):
            # OpenBot ignores `encoding` beside a fileId: the file goes as it is on disk.
            logger.debug("send_file by path: `encoding` %r is not used for a file on disk", args["encoding"])
        if args.get("name") not in (None, "") and not isinstance(args["name"], str):
            raise FileRefused("`name` must be a string. Nothing was sent.")
        fd, size = await _open_in_thread(_open_inside, self.cwd, path)
        opened = _ThreadFd(fd)
        try:
            name = upload_name(args.get("name"), path)
            if size == 0:
                raise FileRefused(f"{name} is empty. Nothing was sent.")
            return {"fileId": await self._upload(opened, size, name)}
        finally:
            opened.close()

    async def _upload(self, opened: _ThreadFd, size: int, name: str) -> str:
        headers = {
            **self.connection.headers(self.run_assertion),
            FILE_NAME_HEADER: quote(name, safe=""),
            # No guess from this host's mimetypes table (it differs between hosts):
            # OpenBot reads the type from the name and the bytes themselves.
            "content-type": "application/octet-stream",
            "content-length": str(size),
        }

        whole_file_read = False

        async def body():
            # The first `size` bytes the file holds as it is read, `size` being
            # its length when it was opened: the body matches Content-Length,
            # or the upload is refused.
            nonlocal whole_file_read
            left = size
            while left:
                chunk = await opened.read(min(_CHUNK, left))
                if not chunk:
                    raise FileRefused(f"{name} got shorter while it was being sent. Nothing was sent.")
                left -= len(chunk)
                yield chunk
            whole_file_read = True

        try:
            async with self.connection.client() as client:
                response = await client.post(FILES_PATH, content=body(), headers=headers)
        except ProxySettingsInvalid as error:
            raise UploadFailed(f"The file could not be sent: {error}. Nothing was sent.") from error
        except httpx.TransportError as error:
            raise UploadFailed(_connection_failure(error, whole_file_sent=whole_file_read, size=size)) from error
        location = response.headers.get("location")
        if 300 <= response.status_code < 400 and location:
            # Redirects are not followed (the credentials stay with OpenBot):
            # usually OPENBOT_URL names http:// for an https:// OpenBot, or
            # lacks the path OpenBot is served under.
            shown = _shown_setting(location)
            logger.warning("OpenBot answered an upload with a redirect (%d) to %s; check OPENBOT_URL (now %s)",
                           response.status_code, shown, _shown_setting(self.connection.url))
            raise UploadFailed(
                f"OpenBot answered a redirect ({response.status_code}) to {shown}. The agent's credentials "
                "are not sent on to another address. Nothing was sent."
            )
        if not response.is_success:
            raise UploadFailed(_refusal_text(response, nothing="sent"))
        file_id = _problem(response).get("fileId")
        if not isinstance(file_id, str) or not file_id:
            raise UploadFailed(f"OpenBot answered {response.status_code} without a fileId. Nothing was sent.")
        return file_id

    def rewrite_message(self, message: Any) -> Any:
        """An AG-UI assistant message with forwarded arguments in place of the model's.

        Refused calls are left out; None when nothing of the message is left.
        """
        calls = getattr(message, "tool_calls", None)
        if not calls or not any(call.id in self._forwarded or call.id in self._refused for call in calls):
            return message
        kept = [
            call.model_copy(update={"function": call.function.model_copy(
                update={"arguments": json.dumps(self._forwarded[call.id])})})
            if call.id in self._forwarded else call
            for call in calls if call.id not in self._refused
        ]
        if not kept and not getattr(message, "content", None):
            return None
        return message.model_copy(update={"tool_calls": kept or None})

    def rewrite_blocks(self, blocks: list) -> list:
        """Content blocks as the client may see them: refused send_file calls left out, forwarded inputs in place."""
        shown = []
        for block in blocks:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                if block.get("id") in self._refused:
                    continue
                if block.get("id") in self._forwarded:
                    block = {**block, "input": self._forwarded[block["id"]]}
            shown.append(block)
        return shown


# ── download ──

def _name_from_disposition(header: Optional[str]) -> Optional[str]:
    """The file name in a Content-Disposition header (RFC 6266), ``filename*`` first."""
    if not header:
        return None
    params: dict[str, str] = {}
    for key, value in _DISPOSITION_PARAM.findall(header):
        value = value.strip()
        if value.startswith('"') and value.endswith('"') and len(value) >= 2:
            value = re.sub(r"\\(.)", r"\1", value[1:-1])
        params.setdefault(key.lower(), value)
    extended = params.get("filename*")
    if extended:
        charset, _, rest = extended.partition("'")
        _, _, encoded = rest.partition("'")
        try:
            name = unquote(encoded, encoding=charset or "utf-8", errors="strict")
        except (LookupError, UnicodeDecodeError):
            name = ""
        if name:
            return name
    return params.get("filename") or None


def _safe_name(name: str) -> str:
    """A served name made a plain file name: ``\\`` and ``:`` replaced by ``_``, then its last part
    after ``/``, no control characters or noncharacters, no leading dots (never a hidden file), at
    most 255 bytes; "" when nothing usable is left."""
    # On Windows ``C:x`` joined to a directory on another drive leaves it, and ``a:b`` names a stream of ``a``.
    plain = _plain_name(_NONCHARACTERS.sub("", name).replace("\\", "_").replace(":", "_"), separators="/")
    # Dots and padding together: trimming ". .env" of its dot alone would leave ".env".
    return plain.lstrip(_NAME_PADDING + ".").rstrip(_NAME_PADDING)


def _dot_part(parts: tuple[str, ...]) -> Optional[str]:
    """The first of ``parts`` that starts with a dot (``.env``, ``.git``, ``..``), if any."""
    return next((part for part in parts if part.startswith(".")), None)


def _save_target(root: Path, given: str) -> tuple[Path, bool]:
    """Where to save, required to stay under ``root`` (symlinks followed).

    Returns the path and whether it is a directory to save into under the
    attachment's own name (``given`` ends with ``/`` or names a directory).
    No part of the path under ``root``, as given or with symlinks followed,
    may start with a dot (``.env``, ``.git/config``, ``..``), and a file
    ``given`` names must not exist yet (a symlink counts, even a dangling one):
    a download never replaces a file.
    """
    candidate = Path(given).expanduser()
    absolute = candidate if candidate.is_absolute() else root / candidate
    resolved = absolute.resolve()
    if not _inside(resolved, root):
        raise FileRefused(
            f"{given} is outside the working directory ({root}). Attachments can only be saved "
            "inside it. Nothing was downloaded."
        )
    as_given = absolute.parts[len(root.parts):] if absolute.is_relative_to(root) else ()
    hidden = _dot_part(as_given) or _dot_part(resolved.parts[len(root.parts):])
    if hidden is not None:
        raise FileRefused(
            f"{given} has a part that starts with a dot ({hidden}). Attachments are never saved as or "
            "under a hidden file or directory, nor through `..`. Give `save_as` another path. "
            "Nothing was downloaded."
        )
    if resolved == root or given.endswith(("/", os.sep)) or resolved.is_dir():
        return resolved, True
    if os.path.lexists(absolute) or os.path.lexists(resolved):
        raise FileRefused(_taken(given))
    return resolved, False


def _taken(given: Any) -> str:
    return (f"{given} already exists, and a download never replaces a file. Give `save_as` a name that is "
            "not taken, or leave it out to save under attachments/ (numbered when taken). "
            "Nothing was downloaded.")


def _uses_dir_fd() -> bool:
    """Whether files can be made relative to a directory descriptor (not on Windows)."""
    return all(call in os.supports_dir_fd for call in (os.open, os.mkdir, os.rename, os.unlink))


def _outside_refusal(directory: Path, root: Path) -> FileRefused:
    return FileRefused(
        f"{directory} turned out to be outside the working directory ({root}). Attachments can "
        "only be saved inside it. Nothing was downloaded."
    )


def _not_a_directory(part: Path) -> FileRefused:
    return FileRefused(
        f"{part} is a file, not a directory, so nothing can be saved in it. Give `save_as` another path. "
        "Nothing was downloaded."
    )


def _make_dir_inside(root: Path, directory: Path) -> tuple[Optional[int], list[Path]]:
    """``directory`` under ``root``, made where missing, and opened. Returns (its fd, the directories made).

    Each part is made and opened relative to the one before it, starting at
    ``root``, without following a symbolic link, so nothing is made outside
    ``root`` even if a part was swapped for a link after it was checked. The
    fd is None where files cannot be made relative to a directory descriptor
    (Windows); there each part is checked by path once made.
    """
    parts = directory.parts[len(root.parts):]  # `directory` was checked to be under `root`
    made: list[Path] = []
    if not _uses_dir_fd():
        current = root
        try:
            for part in parts:
                current = current / part
                try:
                    current.mkdir()
                    made.append(current)
                except FileExistsError:
                    pass
                if not _inside(current.resolve(), root):
                    raise _outside_refusal(directory, root)
                if not current.is_dir():
                    raise _not_a_directory(current)
        except BaseException:
            _remove_dirs(made)
            raise
        return None, made
    fd = os.open(root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        current = root
        for part in parts:
            current = current / part
            try:
                os.mkdir(part, 0o777, dir_fd=fd)
                made.append(current)
            except FileExistsError:
                pass
            try:
                child = os.open(part, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0),
                                dir_fd=fd)
            except OSError as error:
                if error.errno not in (errno.ELOOP, errno.ENOTDIR):
                    raise
                # A symbolic link (it could lead anywhere; macOS answers ENOTDIR
                # for one too) or a file where a directory should be.
                try:
                    is_link = stat.S_ISLNK(os.stat(part, dir_fd=fd, follow_symlinks=False).st_mode)
                except OSError:
                    is_link = True
                if is_link:
                    raise _outside_refusal(directory, root) from error
                raise _not_a_directory(current) from error
            os.close(fd)
            fd = child
        real = _path_of_fd(fd)
        if real is not None and not real.is_relative_to(root):
            raise _outside_refusal(directory, root)
        return fd, made
    except BaseException:
        os.close(fd)
        _remove_dirs(made)
        raise


def _remove_dirs(made: list[Path]) -> None:
    """Remove the directories a failed download made, deepest first, while they are empty."""
    for directory in reversed(made):
        try:
            directory.rmdir()
        except OSError as error:
            # Not empty (something else saved there meanwhile) is expected;
            # anything else leaves directories behind that someone should know of.
            if error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                logger.warning("Could not remove %s, made for a download that failed: %s",
                               directory, _error_text(error))
            return


#: How many numbered names a download tries before giving up.
_MAX_NUMBERED_NAMES = 10_000


def _numbered(name: str, number: int) -> str:
    """``name (number)``, the number before the extension, cut to fit :data:`MAX_NAME_BYTES` keeping both."""
    return _fit_with(name, f" ({number})")


#: errno values of a file system that makes no hard links (FAT, exFAT, some network shares).
_NO_HARD_LINKS = frozenset(
    getattr(errno, name) for name in ("EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "ENOSYS", "EACCES")
    if hasattr(errno, name))


def _give_name(directory: Path, dir_fd: Optional[int], temp: str, name: str) -> None:
    """Give ``temp`` the name ``name``, which must be free: FileExistsError when it is taken.

    A hard link is made under ``name`` (link(2) never replaces a file), then
    ``temp`` goes. Where the file system makes no hard links, ``name`` is
    claimed with an empty file made with ``O_EXCL`` and ``temp`` is renamed
    over that claim, its own.
    """
    try:
        if dir_fd is not None:
            os.link(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        else:
            os.link(directory / temp, directory / name)
    except FileExistsError:
        raise
    except OSError as error:
        if error.errno not in _NO_HARD_LINKS:
            raise
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        if dir_fd is not None:
            os.close(os.open(name, flags, 0o666, dir_fd=dir_fd))
        else:
            os.close(os.open(directory / name, flags, 0o666))
        try:
            if dir_fd is not None:
                os.rename(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            else:
                os.replace(directory / temp, directory / name)
        except BaseException:
            _unlink(directory, dir_fd, name)
            raise
        return
    # Saved under its name; only the temporary name is left to go. Failing
    # that is logged: the file is saved and must not be reported otherwise.
    try:
        if dir_fd is not None:
            os.unlink(temp, dir_fd=dir_fd)
        else:
            (directory / temp).unlink()
    except OSError as error:
        logger.warning("%s: saved %s, but could not remove its temporary file %s: %s", DOWNLOAD_TOOL_NAME,
                       directory / name, directory / temp, _error_text(error))


def _unlink(directory: Path, dir_fd: Optional[int], name: str) -> None:
    """Remove a file a failed download made. Only cleanup: an error is logged, never raised over the failure."""
    try:
        if dir_fd is not None:
            os.unlink(name, dir_fd=dir_fd)
        else:
            (directory / name).unlink()
    except FileNotFoundError:
        pass
    except OSError as error:
        logger.warning("Could not remove %s after a failed download: %s", directory / name, _error_text(error))


def _place(directory: Path, dir_fd: Optional[int], temp: str, name: str, numbered: bool) -> str:
    """Give the downloaded ``temp`` its name; returns that name. A file already there is never replaced.

    ``numbered``: the first free one of ``name``, ``name (2)``... (two
    downloads saving at once never pick the same one); otherwise ``name``
    itself, refused (FileRefused) when it is taken.
    """
    for number in range(1, (_MAX_NUMBERED_NAMES if numbered else 1) + 1):
        candidate = name if number == 1 else _numbered(name, number)
        try:
            _give_name(directory, dir_fd, temp, candidate)
        except FileExistsError:
            if numbered:
                continue
            raise FileRefused(_taken(directory / name)) from None
        return candidate
    raise FileRefused(
        f"{directory} already holds {_MAX_NUMBERED_NAMES} files named like {name}. Nothing was downloaded.")


async def _waited_through_cancels(future: asyncio.Future) -> None:
    """Wait for ``future`` to end, however often this task is cancelled meanwhile.

    For cleanup after a first cancel: a second one must not leave a worker
    thread using a descriptor or a file the cleanup then closes or removes.
    The caller raises the cancel it is handling once this returns.
    """
    while not future.done():
        try:
            await asyncio.wait({future})
        except asyncio.CancelledError:
            pass


async def _to_the_end(awaitable) -> None:
    """Run cleanup to its end even if this task is cancelled meanwhile; then raise any such cancel.

    The cleanup's own error is logged, never raised over the failure being cleaned up after.
    """
    work = asyncio.ensure_future(awaitable)
    cancelled = False
    while not work.done():
        try:
            await asyncio.wait({work})
        except asyncio.CancelledError:
            cancelled = True
    if not work.cancelled() and work.exception() is not None:
        logger.warning("Cleanup after a failed download failed: %s", _error_text(work.exception()))
    if cancelled:
        raise asyncio.CancelledError


async def _in_thread_to_the_end(call, *args):
    """``call(*args)`` in a worker thread, awaited to its end even if the caller is cancelled meanwhile."""
    work = asyncio.ensure_future(asyncio.to_thread(call, *args))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        await _waited_through_cancels(work)
        raise


async def _in_thread_undone_if_cancelled(call, undo, *args):
    """``call(*args)`` in a worker thread, awaited to its end even if the caller is cancelled meanwhile.

    On a cancel, what the call made is undone (``undo(result)``, in a thread)
    before the cancel goes on, so nothing it made outlives the download and
    nothing it still uses (a directory descriptor) is closed under it.
    """
    work = asyncio.ensure_future(asyncio.to_thread(call, *args))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        await _waited_through_cancels(work)
        if not work.cancelled() and work.exception() is None:
            await _waited_through_cancels(asyncio.ensure_future(asyncio.to_thread(undo, work.result())))
        raise


def _undo_dir(opened: tuple[int | None, list[Path]]) -> None:
    dir_fd, made = opened
    if dir_fd is not None:
        _close_quietly(dir_fd)
    _remove_dirs(made)


def _open_temp(directory: Path, dir_fd: Optional[int]) -> tuple[int, str]:
    """A new file in ``directory``, created with the usual permissions (0666 less the umask).

    ``tempfile.mkstemp`` makes 0600 files; a Claude CLI running as another user could not read them.
    """
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    for _ in range(100):
        temp = f".download-{secrets.token_hex(8)}"
        try:
            if dir_fd is not None:
                return os.open(temp, flags, 0o666, dir_fd=dir_fd), temp
            return os.open(directory / temp, flags, 0o666), temp
        except FileExistsError:
            continue
    raise FileExistsError(f"Could not create a temporary file in {directory}")


def _too_large() -> FileRefused:
    return FileRefused(
        f"The attachment is larger than {DOWNLOAD_LIMIT_BYTES} bytes, the most this tool saves. "
        "Nothing was downloaded."
    )


def _declared_length(response: httpx.Response) -> Optional[int]:
    """The body's length as served, when it says one and the bytes are not encoded; None otherwise.

    OpenBot streams a file over 8 MB without ``Content-Length``; then the body
    is read to its end.
    """
    if response.headers.get("content-encoding", "identity").lower() != "identity":
        return None
    declared = response.headers.get("content-length", "")
    return int(declared) if declared.isascii() and declared.isdigit() else None


async def download_attachment(
    connection: OpenBotConnection, run_assertion: str, cwd: Any, attachment_id: Any, save_as: Any = None,
) -> tuple[Path, int]:
    """Save the bytes of an attachment in the run's conversation under ``cwd``. Returns (path, bytes saved).

    By default it is saved as ``attachments/<its name>`` (the served name made
    safe, else the attachment id), numbered when that name is taken.
    ``save_as`` names the file instead, refused when a file (or a symlink) is
    already there, or a directory to save into when it ends with ``/`` or is
    one; it is trimmed and cleaned of control characters and reordering marks
    first, and refused when nothing is left or when a part of it under the
    working directory starts with a dot. A download never replaces a file.
    A failure or a cancel removes the temporary file and the directories
    made, except a cancel while the finished file is given its name: the file
    is saved by then, so it is kept and a warning names it.
    """
    if not attachment_id or not isinstance(attachment_id, str):
        raise FileRefused("Give the attachment's id. Nothing was downloaded.")
    if not _ATTACHMENT_ID.fullmatch(attachment_id):
        raise FileRefused(
            f"{attachment_id!r} is not an attachment id (letters, digits, '-' and '_' only). Nothing was downloaded."
        )
    if save_as is not None and not isinstance(save_as, str):
        raise FileRefused("`save_as` must be a string path. Nothing was downloaded.")
    # A name the model gives is cleaned as a served one is: no control
    # characters or reordering marks, no padding at either end.
    if save_as:
        cleaned = _NONCHARACTERS.sub("", _without_controls(save_as)).strip(_NAME_PADDING)
        if not cleaned:
            raise FileRefused("`save_as` has no usable characters. Give a path, or leave it out to save under "
                              "attachments/. Nothing was downloaded.")
        save_as = cleaned
    else:
        save_as = ""
    root = await asyncio.to_thread(_workdir, cwd)
    target, into = await asyncio.to_thread(_save_target, root, save_as or "attachments/")
    headers = {**connection.headers(run_assertion), "accept-encoding": "identity"}
    try:
        client = connection.client()
    except ProxySettingsInvalid as error:
        raise FileRefused(f"The attachment could not be downloaded: {error}. Nothing was downloaded.") from error
    async with client, contextlib.AsyncExitStack() as request:
        try:
            response = await request.enter_async_context(
                client.stream("GET", f"{FILES_PATH}/{attachment_id}", headers=headers))
        except httpx.TransportError as error:
            again = " It may work if you try again." if isinstance(error, httpx.TimeoutException) else ""
            raise FileRefused(f"OpenBot could not be reached ({_error_text(error)}).{again} "
                              "Nothing was downloaded.") from error
        if response.status_code != 200:
            await response.aread()
            location = response.headers.get("location")
            if 300 <= response.status_code < 400 and location:
                raise FileRefused(
                    f"OpenBot answered a redirect ({response.status_code}) to {_shown_setting(location)}. The agent's "
                    "credentials are not sent on to another address, so nothing was downloaded."
                )
            raise FileRefused(_refusal_text(response, nothing="downloaded"))
        declared = _declared_length(response)
        if declared is not None and declared > DOWNLOAD_LIMIT_BYTES:
            raise _too_large()
        directory = target if into else target.parent
        if into:
            served = _safe_name(_name_from_disposition(response.headers.get("content-disposition")) or "")
            name = served or attachment_id
        else:
            name = target.name
        dir_fd, made = await _in_thread_undone_if_cancelled(_make_dir_inside, _undo_dir, root, directory)
        saved = False  # once the file has its name, it is kept whatever happens next
        try:
            def undo_temp(opened: tuple[int, str]) -> None:
                _close_quietly(opened[0])
                _unlink(directory, dir_fd, opened[1])

            fd, temp = await _in_thread_undone_if_cancelled(_open_temp, undo_temp, directory, dir_fd)
            saving = _ThreadFd(fd)
            written = 0
            try:
                try:
                    # Content-Encoding is undone: what is saved is the attachment itself.
                    async for chunk in response.aiter_bytes(_CHUNK):
                        written += len(chunk)
                        if written > DOWNLOAD_LIMIT_BYTES:
                            raise _too_large()
                        await saving.write_all(chunk)
                except httpx.TransportError as error:
                    raise FileRefused(
                        f"The download from OpenBot was cut off ({_error_text(error)}). Nothing was downloaded."
                    ) from error
                if declared is not None and written != declared:
                    raise FileRefused(
                        f"The download from OpenBot was cut off: {written} of {declared} bytes arrived. "
                        "Nothing was downloaded."
                    )
                saving.close()
                placing = asyncio.ensure_future(asyncio.to_thread(_place, directory, dir_fd, temp, name, into))
                try:
                    name = await asyncio.shield(placing)
                except asyncio.CancelledError:
                    # Naming the file runs to its end. Once it has, the file
                    # is saved and kept.
                    await _waited_through_cancels(placing)
                    if not placing.cancelled() and (failed := placing.exception()) is not None:
                        logger.warning("%s: the download was cancelled while its file was put in place, and "
                                       "that failed too: %s", DOWNLOAD_TOOL_NAME, _error_text(failed))
                    if not placing.cancelled() and placing.exception() is None:
                        saved = True
                        logger.warning("%s: the download was cancelled once saved; %s is kept",
                                       DOWNLOAD_TOOL_NAME, directory / placing.result())
                    raise
                saved = True
            except BaseException:
                if not saved:
                    async def discard_temp() -> None:
                        await saving.aclose()  # the write thread is done with it before it is removed
                        await asyncio.to_thread(_unlink, directory, dir_fd, temp)

                    await _to_the_end(discard_temp())
                raise
        except BaseException:
            if not saved:
                await _to_the_end(asyncio.to_thread(_remove_dirs, made))
            raise
        finally:
            if dir_fd is not None:
                os.close(dir_fd)
    # Reported under the root as the file system spells it, the path the file
    # is at (on macOS `directory` may be spelled in another case).
    return root.joinpath(*directory.parts[len(root.parts):], name), written


def create_download_tool(connection: OpenBotConnection, run_assertion: str, cwd: Any) -> Any:
    """The in-process MCP tool that saves a file from the run's conversation."""
    from claude_agent_sdk import tool

    @tool(
        DOWNLOAD_TOOL_NAME,
        "Download a file attached to a message in this conversation and save it in the working "
        "directory, so you can open it with your other tools (a zip, a spreadsheet, any binary). "
        "Returns the path it was saved at.",
        {
            "type": "object",
            "properties": {
                "attachment_id": {"type": "string", "description": "The attachment's id, as the conversation gives it."},
                "save_as": {
                    "type": ["string", "null"],
                    "description": (
                        "Where to save it, relative to the working directory or an absolute path inside "
                        "it: a file name not taken yet (a file is never replaced), or a directory ending "
                        "with /. No part may start with a dot. Defaults to attachments/<its name>, "
                        "numbered when taken."
                    ),
                },
            },
            "required": ["attachment_id"],
        },
    )
    async def download(args: dict) -> dict:
        attachment_id = args.get("attachment_id")
        try:
            # Read before anything is saved: failing after, it would report a saved file as not downloaded.
            root = await asyncio.to_thread(_workdir, cwd)
            saved, size = await download_attachment(
                connection, run_assertion, cwd, attachment_id, args.get("save_as"))
        except (FileRefused, httpx.HTTPError, OSError, ValueError, RuntimeError) as error:
            logger.warning("%s %r not downloaded: %s", DOWNLOAD_TOOL_NAME, attachment_id, _error_text(error),
                           exc_info=not isinstance(error, (FileRefused, httpx.HTTPError)))
            return {"content": [{"type": "text", "text": f"Not downloaded: {_error_text(error)}"}], "is_error": True}
        except Exception as error:  # a fault of the adapter's own: still answered, never left to the SDK
            logger.exception("%s %r not downloaded", DOWNLOAD_TOOL_NAME, attachment_id)
            return {"content": [{"type": "text", "text": f"Not downloaded: {_error_text(error)}"}], "is_error": True}
        shown = saved.relative_to(root) if saved.is_relative_to(root) else saved
        return {"content": [{"type": "text", "text": f"Saved to {shown} ({size} bytes)."}]}

    return download
