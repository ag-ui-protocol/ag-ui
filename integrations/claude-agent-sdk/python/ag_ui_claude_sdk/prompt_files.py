"""System prompt files the adapter writes for a run, and their cleanup.

A prompt file a caller configures ({"type": "file", "path": ...}) reaches
Claude Code as ``--system-prompt-file``. When the adapter adds the run's state
and context to it, the combined text must stay a file: as a string it would go
to Claude Code as one ``--system-prompt`` argument, and Linux refuses a single
argument over 128 KiB, so the CLI would not start.

The adapter writes the combined text to a file of its own, readable only by
this process's user. The process that reads it removes it when that process
ends (``release``). A file the caller configured is never removed: only paths
``materialize`` returned are.
"""

from __future__ import annotations

import atexit
import os
import shutil
import tempfile
import threading
from typing import Any, Optional

_lock = threading.Lock()
_directory: Optional[str] = None
_owned: set[str] = set()


def _prompt_directory() -> str:
    global _directory
    if _directory is None or not os.path.isdir(_directory):
        # mkdtemp creates the directory with mode 0700.
        _directory = tempfile.mkdtemp(prefix="ag-ui-claude-system-prompts-")
    return _directory


def materialize(text: str) -> dict:
    """Write ``text`` to a new file of the adapter's and return the SDK's file prompt for it."""
    with _lock:
        directory = _prompt_directory()
        descriptor, path = tempfile.mkstemp(dir=directory, suffix=".md")
        _owned.add(path)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        file.write(text)
    return {"type": "file", "path": path}


def owned_path(options: Any) -> Optional[str]:
    """The adapter-written prompt file these options name, or None."""
    prompt = getattr(options, "system_prompt", None)
    if isinstance(prompt, dict) and prompt.get("type") == "file":
        path = prompt.get("path")
        with _lock:
            if path in _owned:
                return path
    return None


def release(options: Any) -> None:
    """Remove the adapter-written prompt file these options name, if any. Safe to repeat."""
    path = owned_path(options)
    if path is None:
        return
    with _lock:
        _owned.discard(path)
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


@atexit.register
def _remove_all() -> None:
    # Backstop for options that were built but never reached a process.
    with _lock:
        _owned.clear()
        directory = _directory
    if directory:
        shutil.rmtree(directory, ignore_errors=True)
