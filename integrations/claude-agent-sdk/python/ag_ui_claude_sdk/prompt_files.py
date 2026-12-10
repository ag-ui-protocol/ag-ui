"""System prompt files the adapter writes for a run, and their cleanup.

A prompt file a caller configures ({"type": "file", "path": ...}) reaches
Claude Code as ``--system-prompt-file``. When the adapter adds the run's state,
context or guidance to it, the combined text must stay a file: as a string it
would go to Claude Code as one ``--system-prompt`` argument, and Linux refuses
a single argument over 128 KiB, so the CLI would not start.

The adapter writes the combined text to a file of its own. Only the identity
the CLI runs as can read it: this process's user, or the user the options name
(``ClaudeAgentOptions.user``), who is given the file. The process that reads it
removes it when that process ends (``release``). A file the caller configured
is never removed: only paths ``materialize`` returned are.
"""

from __future__ import annotations

import atexit
import logging
import os
import shutil
import stat
import tempfile
import threading
from typing import Any, Optional, Union

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_directory: Optional[str] = None
_owned: set[str] = set()


def _prompt_directory() -> str:
    global _directory
    if _directory is None or not os.path.isdir(_directory):
        # mkdtemp creates the directory with mode 0700.
        _directory = tempfile.mkdtemp(prefix="ag-ui-claude-system-prompts-")
    return _directory


def _uid_of(user: Union[str, int, None]) -> Optional[int]:
    """The uid the CLI is launched as, or None when it runs as this process's user."""
    if user is None:
        return None
    if isinstance(user, int):
        uid = user
    else:
        import pwd

        uid = pwd.getpwnam(user).pw_uid
    return None if uid == os.geteuid() else uid


def materialize(text: str, *, user: Union[str, int, None] = None) -> dict:
    """Write ``text`` to a new file of the adapter's and return the SDK's file prompt for it.

    ``user`` is the identity the CLI is launched as (``ClaudeAgentOptions.user``).
    When it is another user, the file is given to that user, still mode 0600, and
    the directory lets other users pass through it (0711) without listing it, so
    the CLI can open its file by its unguessable name and nobody else can read it.
    """
    uid = _uid_of(user)
    with _lock:
        directory = _prompt_directory()
        if uid is not None:
            os.chmod(directory, stat.S_IRWXU | stat.S_IXGRP | stat.S_IXOTH)
        descriptor, path = tempfile.mkstemp(dir=directory, suffix=".md")
        _owned.add(path)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            file.write(text)
            if uid is not None:
                os.fchown(file.fileno(), uid, -1)
    except BaseException:
        # Nothing will name this file again, so nothing else could remove it.
        _forget(path)
        raise
    return {"type": "file", "path": path}


def owned_path(options: Any) -> Optional[str]:
    """The adapter-written prompt file these options name, or None."""
    return _owned_prompt(getattr(options, "system_prompt", None))


def _owned_prompt(prompt: Any) -> Optional[str]:
    if isinstance(prompt, dict) and prompt.get("type") == "file":
        path = prompt.get("path")
        with _lock:
            if path in _owned:
                return path
    return None


def _forget(path: str) -> None:
    with _lock:
        _owned.discard(path)
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        # Cleanup must never fail a run or a worker's shutdown; the atexit
        # hook removes the directory with whatever is left in it.
        logger.warning(f"Could not remove system prompt file {path}: {exc}")


def release(options: Any) -> None:
    """Remove the adapter-written prompt file these options name, if any. Safe to repeat."""
    release_prompt(getattr(options, "system_prompt", None))


def release_prompt(prompt: Any) -> None:
    """Remove the file of a prompt ``materialize`` returned. Any other prompt is left alone."""
    path = _owned_prompt(prompt)
    if path is not None:
        _forget(path)


@atexit.register
def _remove_all() -> None:
    # Backstop for options that were built but never reached a process.
    with _lock:
        _owned.clear()
        directory = _directory
    if directory:
        shutil.rmtree(directory, ignore_errors=True)
