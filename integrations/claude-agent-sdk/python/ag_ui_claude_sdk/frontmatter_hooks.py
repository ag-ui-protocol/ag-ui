"""The ``hooks`` that skills, slash commands and subagents declare in their frontmatter.

``settings_hooks`` decides which directories the CLI may load for a run; this
module lists the files in them and reads what each declares, as the CLI
(checked against 2.1.350) does. The files are the user's and the project's, so
the work is bounded: past a limit, or when a file cannot be made out, it raises
``Unclear`` and the caller takes a hook to match.
"""

import errno
import os
import re
import stat
import subprocess
from collections.abc import Iterable, Iterator, Mapping
from pathlib import Path
from typing import Any

#: The most directory entries and files one look goes through, and the longest frontmatter it reads.
MOST_ENTRIES = 100_000
MOST_FILES = 5_000
MOST_FRONTMATTER_BYTES = 64 * 1024

#: Where a ``.claude`` directory keeps them.
DEFINITION_DIRECTORIES = ("skills", "commands", "agents")

_GIT_SECONDS = 10

#: The CLI's frontmatter: from a first line of ``---`` to the next ``---``, wherever that is.
_OPENING = re.compile(r"\ufeff*---[\s\ufeff]*\n")

#: What a top-level ``hooks`` key cannot do without: the key itself, or a way
#: to write it otherwise (an escape, ``? key``, an alias as the key). Text
#: without any of these declares no hooks, even when it is not valid YAML.
_MAY_DECLARE_HOOKS = re.compile(r"""(?<![\w-])hooks["']?\s*:|\\|(?:^|[{,])[ \t]*\?\s|\*[^\s,\]}*]+\s*:""", re.MULTILINE)


class Unclear(Exception):
    """A source that is there, but whose hooks the adapter cannot tell. The message says which and why."""


def leads_nowhere(error: Exception) -> bool:
    """Whether ``error`` means there is nothing at a path, for the CLI too: a missing file or a loop of links."""
    return isinstance(error, (FileNotFoundError, NotADirectoryError)) or getattr(error, "errno", None) == errno.ELOOP


class Budget:
    """What is left of the limits for one look."""

    def __init__(self) -> None:
        self._entries = MOST_ENTRIES
        self._seen_files: set[tuple[int, int] | Path] = set()

    def entry(self, directory: "str | Path") -> None:
        self._entries -= 1
        if self._entries < 0:
            raise Unclear(f"{directory}, reached after {MOST_ENTRIES} files and directories, where the adapter stops looking")

    def first_read(self, path: Path, info: os.stat_result) -> bool:
        """Whether the file at ``path`` was not read yet, under this name or another; it then counts."""
        key = (info.st_dev, info.st_ino) if info.st_ino else path
        if key in self._seen_files:
            return False
        if len(self._seen_files) >= MOST_FILES:
            raise Unclear(f"{path}, reached after {MOST_FILES} skills, commands and subagents, where the adapter stops looking")
        self._seen_files.add(key)
        return True


# ── one file ──

def declared_hooks(path: Path, budget: Budget) -> Any:
    """The ``hooks`` value in the file's frontmatter; None when it has none, there is no such file, or it was read before."""
    text = _frontmatter(path, budget)
    if text is None or not _MAY_DECLARE_HOOKS.search(text):
        return None
    try:
        values = _parsed(text)
    except Exception as error:  # YAML errors, and what a value that cannot be built raises
        # The CLI mends some frontmatter that is not valid YAML, and then runs its hooks.
        raise Unclear(f"{path}, whose frontmatter could not be parsed ({type(error).__name__})") from error
    return (values.get("hooks") or None) if isinstance(values, dict) else None


def _frontmatter(path: Path, budget: Budget) -> str | None:
    """The text between the file's ``---`` markers. Only the head of the file is read."""
    try:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode):
            raise Unclear(f"{path}, which is not a regular file")
        if not budget.first_read(path, info):
            return None
        with path.open("rb") as file:
            head = file.read(MOST_FRONTMATTER_BYTES + 1)
    except (OSError, ValueError) as error:
        if leads_nowhere(error):
            return None
        raise Unclear(f"{path}, which could not be read ({type(error).__name__})") from error
    text = head.decode("utf-8", "replace")
    opening = _OPENING.match(text)
    if opening is None:
        if len(head) > MOST_FRONTMATTER_BYTES:
            # The read can end inside a UTF-8 character or before the first newline.
            prefix = text.removesuffix("\ufffd").lstrip("\ufeff")
            if "---".startswith(prefix) or _OPENING.fullmatch(prefix + "\n"):
                raise Unclear(f"{path}, whose opening line exceeds the frontmatter limit")
        return None
    end = text.find("---", opening.end())
    if end >= 0:
        return text[opening.end():end]
    if len(head) > MOST_FRONTMATTER_BYTES:
        raise Unclear(f"{path}, whose frontmatter does not end within {MOST_FRONTMATTER_BYTES} bytes")
    return None


def _parsed(text: str) -> Any:
    # PyYAML comes with uvicorn[standard]. Were it gone, a file that may
    # declare hooks could not be read, which turns `path` off.
    import yaml

    class Loader(yaml.SafeLoader):
        def compose_node(self, parent, index):
            # Merged aliases can grow without bound, and need not mean to the CLI what they mean here.
            if self.check_event(yaml.AliasEvent):
                raise yaml.YAMLError("an alias")
            return super().compose_node(parent, index)

    return yaml.load(text, Loader)


# ── the files the CLI finds ──

def definition_files(directory: Path, budget: Budget, kinds: Iterable[str] = DEFINITION_DIRECTORIES) -> Iterator[Path]:
    """The skills, commands and subagents of a ``.claude`` directory, or only the ``kinds`` given."""
    for kind in kinds:
        yield from (skill_files if kind == "skills" else markdown_files)(directory / kind, budget)


def skill_files(directory: Path, budget: Budget) -> Iterator[Path]:
    """``<skill>/SKILL.md`` in a skills directory, and those synced from claude.ai into its ``synced``."""
    for folder in (directory, directory / "synced"):
        for entry in _entries(str(folder), budget):
            if _is_directory(entry):
                yield folder / entry.name / "SKILL.md"


def markdown_files(directory: Path, budget: Budget) -> Iterator[Path]:
    """The Markdown files in a commands or agents directory, at any depth, through symbolic links too."""
    for _, entries in _tree(str(directory), budget):
        for entry in entries:
            if entry.name.lower().endswith(".md") and not _is_directory(entry):
                yield Path(entry.path)


def nested_skill_files(cwd: Path, env: Mapping[str, str], in_repository: bool, budget: Budget) -> Iterator[Path]:
    """The skills in ``.claude`` directories below ``cwd``.

    The CLI loads those of a directory once Claude reads or writes a file in
    or below it, unless git ignores the directory.
    """
    ignored = _ignored_by_git(cwd, env) if in_repository else frozenset()
    for directory, entries in _tree(str(cwd), budget, ignored):
        if directory != str(cwd) and any(entry.name.lower() == ".claude" for entry in entries):
            yield from skill_files(Path(directory) / ".claude" / "skills", budget)


def _tree(top: str, budget: Budget, skipped: frozenset[str] = frozenset()) -> Iterator[tuple[str, list[os.DirEntry]]]:
    """Each directory from ``top`` down with its entries, once, symbolic links followed."""
    seen = set()
    pending = [top]
    while pending:
        directory = pending.pop()
        try:
            found = os.stat(directory)
        except (OSError, ValueError) as error:
            _pass_over(directory, error)
            continue
        if (found.st_dev, found.st_ino) in seen:
            continue
        seen.add((found.st_dev, found.st_ino))
        entries = _entries(directory, budget)
        yield directory, entries
        pending.extend(entry.path for entry in entries if entry.path not in skipped and _is_directory(entry))


def _entries(directory: str, budget: Budget) -> list[os.DirEntry]:
    entries = []
    try:
        with os.scandir(directory) as listing:
            for entry in listing:
                budget.entry(directory)
                entries.append(entry)
    except OSError as error:
        # Without the right to enter it, the CLI opens nothing in it either.
        if not leads_nowhere(error) and (not isinstance(error, PermissionError) or os.access(directory, os.X_OK)):
            raise Unclear(f"{directory}, which could not be read ({type(error).__name__})") from error
    return sorted(entries, key=lambda entry: entry.name)


def _is_directory(entry: os.DirEntry) -> bool:
    try:
        return entry.is_dir()
    except OSError as error:
        _pass_over(entry.path, error)
        return False


def _pass_over(path: str, error: Exception) -> None:
    """Return when ``error`` keeps the CLI, running as the same user, from ``path`` too; otherwise raise ``Unclear``.

    That is so when nothing is there, and when the way to it leads through a
    directory this user may not enter. After any other error, such as an I/O
    error, the CLI may still get there.
    """
    if not leads_nowhere(error) and getattr(error, "errno", None) != errno.EACCES:
        raise Unclear(f"{path}, which could not be checked ({type(error).__name__})") from error


def _ignored_by_git(cwd: Path, env: Mapping[str, str]) -> frozenset[str]:
    """What git ignores below ``cwd``, a directory with no tracked file given as one; empty when git cannot tell."""
    command = ["git", "-c", "core.fsmonitor=false", "ls-files", "-z", "--others", "--ignored", "--exclude-standard",
               "--directory"]
    try:
        listed = subprocess.run(command, cwd=cwd, env=dict(env), stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=_GIT_SECONDS, check=True).stdout
    except (OSError, ValueError, subprocess.SubprocessError):
        return frozenset()
    return frozenset(os.path.join(cwd, os.path.normpath(os.fsdecode(name))) for name in listed.split(b"\0") if name)
