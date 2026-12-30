"""Whether a PreToolUse hook defined in Claude settings may match a tool.

The Claude CLI runs all PreToolUse hooks of a call at once, so a hook the
adapter installs cannot wait for one defined in settings, nor see its answer.
``settings_hook_covering`` finds such a hook before a run starts. It reads what
the CLI (checked against 2.1.350) reads for the run:

- the user, project and local settings files ``setting_sources`` loads;
- the ``settings`` option, a file or inline JSON;
- managed settings: the system directory's files, macOS managed preferences,
  the Windows registry, and the CLI's saved copy of server-managed settings;
- plugins: given in ``plugins``, listed in ``CLAUDE_CODE_PLUGIN_DIRS``, kept in
  the user's skills directory, or enabled in any of the settings above.

It errs towards a match: a source that is there but cannot be read or
understood counts as one, and a missing file is no source.
"""

import json
import os
import plistlib
import re
import stat
import sys
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_FILE_SOURCES = ("user", "project", "local")

#: Where macOS keeps the preferences an MDM profile sets.
_MANAGED_PREFERENCES = Path("/Library/Managed Preferences")
_REGISTRY_KEY = r"SOFTWARE\Policies\ClaudeCode"

#: Variables that move where the CLI looks for settings or plugins. Set in a
#: settings document's ``env``, they apply once the CLI has read it.
_LOCATION_VARIABLES = ("CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PLUGIN_DIRS", "CLAUDE_CODE_USE_COWORK_PLUGINS", "HOME", "USERPROFILE")


def _system_settings_dir() -> Path:
    if sys.platform == "darwin":
        return Path("/Library/Application Support/ClaudeCode")
    if sys.platform == "win32":
        return Path("C:\\Program Files\\ClaudeCode")
    return Path("/etc/claude-code")


class _Unclear(Exception):
    """A source that is there, but whose hooks the adapter cannot tell. The message says which and why."""


@dataclass(frozen=True)
class _Settings:
    where: str
    values: dict


def matcher_covers(matcher: Any, tool_name: str) -> bool:
    """Whether a PreToolUse matcher may match ``tool_name``, read as the CLI reads it.

    No matcher, ``""`` and ``*`` match every tool. One of only letters, digits,
    ``_``, ``-``, spaces, ``,`` and ``|`` lists exact names, separated by ``|``
    or ``,``. Anything else is a JavaScript regular expression, matching
    anywhere in the name; one Python cannot read, or may read differently (an
    escape of another letter), is taken to match, so no hook is missed.
    """
    if matcher in (None, "", "*"):
        return True
    if not isinstance(matcher, str):
        return True
    if re.fullmatch(r"[A-Za-z0-9_\-, |]+", matcher):
        return tool_name in [name.strip() for name in re.split(r"[|,]", matcher)]
    if re.search(r"\\[^\W_dDwWsSbB]", matcher):
        return True
    try:
        return re.search(matcher, tool_name) is not None
    except re.error:
        return True


def settings_hook_covering(options: Mapping[str, Any], tool_name: str) -> str | None:
    """What in the run's Claude settings may run a PreToolUse hook for ``tool_name``; None when nothing does.

    ``options`` are ``ClaudeAgentOptions`` fields. The answer names the source,
    for a log line. Reads files, so call it off the event loop.
    """
    try:
        return _find(options, tool_name)
    except _Unclear as unclear:
        return str(unclear)
    except (OSError, ValueError, TypeError, AttributeError, RecursionError) as error:
        return f"the Claude settings, which could not be checked ({type(error).__name__}: {error})"


def _find(options: Mapping[str, Any], tool_name: str) -> str | None:
    env = {**os.environ, **(options.get("env") or {})}
    extra = options.get("extra_args") or {}
    cwd = Path(os.path.realpath(options.get("cwd") or os.getcwd()))
    home = Path(env.get("USERPROFILE" if sys.platform == "win32" else "HOME") or Path.home())
    config = cwd / (env.get("CLAUDE_CONFIG_DIR") or home / ".claude")
    sources = _file_sources(options, extra)

    managed = _managed_sources(config)
    documents = [document for source in managed for document in source]
    for document in documents:
        if document.values.get("policyHelper") is not None:
            return f"{document.where}, whose policyHelper decides the managed settings"

    def managed_value(key: str) -> Any:
        # With several managed sources the CLI may take the key from another
        # one than the adapter would, so then no key is taken to turn hooks off.
        return _last_value(managed[0], key) if len(managed) == 1 else None

    if managed_value("disableAllHooks") is True:
        return None
    # Managed hooks, and hooks of plugins managed settings enable, run whatever the other settings say.
    found = _hook_in(documents, tool_name) or _enabled_plugin_in(documents)
    if found or managed_value("allowManagedHooksOnly") is True:
        return found

    own = [*_file_settings(sources, config, cwd, env), *_option_settings(options, extra, cwd)]
    disabling = None if any("disableAllHooks" in document.values for document in documents) else _disabling(own)
    # The CLI drops a settings document with a value it finds invalid, and its
    # disableAllHooks with it. So other sources' hooks count as off only when
    # the document holds nothing else that could be invalid: at most a
    # $schema, which the CLI takes when it is any text.
    if (disabling is not None and set(disabling.values) <= {"$schema", "disableAllHooks"}
            and isinstance(disabling.values.get("$schema", ""), str)):
        return None
    for document in [*documents, *own]:
        variables = document.values.get("env")
        moved = [name for name in _LOCATION_VARIABLES if isinstance(variables, dict) and name in variables]
        if moved:
            return f"{document.where}, whose env sets {moved[0]} and so may load other settings or plugins"
    locked = managed_value("strictPluginOnlyCustomization")
    if not (locked is True or isinstance(locked, list) and "hooks" in locked):
        found = _hook_in([document for document in own if document is not disabling], tool_name)
    return (found or _enabled_plugin_in([*own, *_added_directories(sources, options, extra, cwd)])
            or _hook_in_plugins(_plugin_dirs(sources, options, extra, env, config, cwd, home), tool_name))


# ── reading ──

def _bytes_of(path: Path) -> bytes | None:
    """The file's contents; None when there is no such file."""
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            raise _Unclear(f"{path}, which is not a regular file")
        return path.read_bytes()
    except (FileNotFoundError, NotADirectoryError):
        return None
    except (OSError, ValueError) as error:
        raise _Unclear(f"{path}, which could not be read ({type(error).__name__})") from error


def _names_in(directory: Path) -> list[str]:
    """The directory's entries that are not hidden, sorted; none when there is no such directory."""
    try:
        return sorted(name for name in os.listdir(directory) if not name.startswith("."))
    except (FileNotFoundError, NotADirectoryError):
        return []
    except OSError as error:
        raise _Unclear(f"{directory}, which could not be read ({type(error).__name__})") from error


def _no_such_number(literal: str) -> Any:
    raise ValueError(f"{literal} is not JSON")


def _parsed(text: "bytes | str", where: str) -> _Settings:
    try:
        text = text.decode("utf-8-sig") if isinstance(text, bytes) else text
        # Python would take NaN and Infinity; the CLI rejects a document holding one.
        values = json.loads(text, parse_constant=_no_such_number) if text.strip() else {}
    except (ValueError, RecursionError) as error:
        raise _Unclear(f"{where}, which could not be parsed as JSON") from error
    if not isinstance(values, dict):
        raise _Unclear(f"{where}, which is not a JSON object")
    return _Settings(where, values)


def _document(path: Path) -> Iterator[_Settings]:
    data = _bytes_of(path)
    if data is not None:
        yield _parsed(data, str(path))


# ── settings ──

def _file_sources(options: Mapping[str, Any], extra: Mapping[str, Any]) -> set:
    """The settings files the CLI loads: all when ``setting_sources`` is unset."""
    given = options.get("setting_sources")
    sources = set(_FILE_SOURCES if given is None else given)
    return sources | {name.strip() for name in str(extra.get("setting-sources") or "").split(",") if name.strip()}


def _file_settings(sources: set, config: Path, cwd: Path, env: Mapping[str, str]) -> Iterator[_Settings]:
    """The settings files ``sources`` names, a later one overriding an earlier one."""
    if "user" in sources:
        yield from _document(config / "settings.json")
        if env.get("CLAUDE_CODE_USE_COWORK_PLUGINS"):
            yield from _document(config / "cowork_settings.json")
    if "project" in sources:
        yield from _document(cwd / ".claude" / "settings.json")
    if "local" in sources:
        for root in dict.fromkeys([cwd, *_repository_roots(cwd)]):
            yield from _document(root / ".claude" / "settings.local.json")


def _repository_roots(cwd: Path) -> list[Path]:
    """The root of the git repository ``cwd`` is in, and its main checkout's when it is a linked worktree.

    The CLI keeps settings.local.json there, and still reads one in ``cwd``.
    """
    root = next((directory for directory in (cwd, *cwd.parents) if os.path.lexists(directory / ".git")), None)
    if root is None:
        return []
    if (root / ".git").is_dir():
        return [root]
    link = (_bytes_of(root / ".git") or b"").decode("utf-8", "surrogateescape").strip()
    git_dir = root / link.removeprefix("gitdir:").strip()
    common = _bytes_of(git_dir / "commondir")
    if common is None:  # a submodule: its files are in the root found
        return [root]
    main = Path(os.path.realpath(git_dir / common.decode("utf-8", "surrogateescape").strip()))
    return [root, main.parent]


def _option_settings(options: Mapping[str, Any], extra: Mapping[str, Any], cwd: Path) -> Iterator[_Settings]:
    """The ``settings`` option (and a ``settings`` extra argument): inline JSON or a file, relative to ``cwd``."""
    for value, where in ((options.get("settings"), "the `settings` option"),
                         (extra.get("settings"), "the `settings` extra argument")):
        text = str(value or "").strip()
        if text.startswith("{"):
            yield _parsed(text, where)
        elif text:
            yield from _document(cwd / text)


def _added_directories(sources: set, options: Mapping[str, Any], extra: Mapping[str, Any], cwd: Path) -> Iterator[_Settings]:
    """The settings files of added directories, of which the CLI takes the enabled plugins but no hooks."""
    if not sources:
        return
    for directory in [*(options.get("add_dirs") or []), *([extra["add-dir"]] if extra.get("add-dir") else [])]:
        for name in ("settings.json", "settings.local.json"):
            yield from _document(cwd / directory / ".claude" / name)


def _managed_sources(config: Path) -> list[list[_Settings]]:
    """The managed settings on this machine, by source; a source setting nothing is left out."""
    system = _system_settings_dir()
    drop_ins = system / "managed-settings.d"
    files = [system / "managed-settings.json",
             *(drop_ins / name for name in _names_in(drop_ins) if name.endswith(".json"))]
    sources = [[document for path in files for document in _document(path)],
               list(_document(config / "remote-settings.json")), *_managed_by_os()]
    return [source for source in sources if any(document.values for document in source)]


def _managed_by_os() -> Iterator[list[_Settings]]:
    if sys.platform == "darwin":
        import pwd
        user = pwd.getpwuid(os.getuid()).pw_name
        for directory in (_MANAGED_PREFERENCES / user, _MANAGED_PREFERENCES):
            path = directory / "com.anthropic.claudecode.plist"
            data = _bytes_of(path)
            if data is None:
                continue
            try:
                values = plistlib.loads(data)
            except Exception as error:  # plistlib raises parser errors of several kinds
                raise _Unclear(f"{path}, which could not be parsed") from error
            if not isinstance(values, dict):
                raise _Unclear(f"{path}, which is not a dictionary")
            yield [_Settings(str(path), values)]
    elif sys.platform == "win32":
        import winreg
        for hive, name in ((winreg.HKEY_LOCAL_MACHINE, "HKLM"), (winreg.HKEY_CURRENT_USER, "HKCU")):
            where = f"{name}\\{_REGISTRY_KEY}"
            try:
                with winreg.OpenKey(hive, _REGISTRY_KEY) as key:
                    value, _ = winreg.QueryValueEx(key, "Settings")
            except FileNotFoundError:
                continue
            except OSError as error:
                raise _Unclear(f"{where}, which could not be read ({type(error).__name__})") from error
            if not isinstance(value, str):
                raise _Unclear(f"{where}, which is not text")
            yield [_parsed(value, where)]


def _last_value(documents: list[_Settings], key: str) -> Any:
    return next((document.values[key] for document in reversed(documents) if key in document.values), None)


def _disabling(documents: list[_Settings]) -> _Settings | None:
    """The document whose ``disableAllHooks: true`` holds: the last one that sets the key."""
    last = next((document for document in reversed(documents) if "disableAllHooks" in document.values), None)
    return last if last is not None and last.values["disableAllHooks"] is True else None


# ── hooks ──

def _hook_in(documents: list[_Settings], tool_name: str) -> str | None:
    return next((document.where for document in documents
                 if _covers(document.values.get("hooks"), document.where, tool_name)), None)


def _covers(hooks: Any, where: str, tool_name: str) -> bool:
    """Whether a ``hooks`` setting (event name to matchers) has a PreToolUse hook that may match ``tool_name``.

    A hook's ``if`` is not read: it only narrows what the matcher lets through.
    """
    unclear = _Unclear(f"{where}, whose hooks are not in a form the adapter can read")
    if hooks is None:
        return False
    if not isinstance(hooks, dict):
        raise unclear
    matchers = hooks.get("PreToolUse", [])
    if not isinstance(matchers, list):
        raise unclear
    for matcher in matchers:
        if not isinstance(matcher, dict) or not isinstance(matcher.get("hooks"), list):
            raise unclear
    return any(matcher["hooks"] and matcher_covers(matcher.get("matcher"), tool_name) for matcher in matchers)


# ── plugins ──

def _enabled_plugin_in(documents: list[_Settings]) -> str | None:
    """A marketplace plugin one of the settings enables.

    Where the CLI loads such a plugin from depends on its marketplace, so its
    hooks are not looked up: any enabled one counts. Plugins loaded from a
    directory of their own are read by ``_hook_in_plugins``.
    """
    for document in documents:
        enabled = document.values.get("enabledPlugins")
        if enabled is None:
            continue
        if not isinstance(enabled, dict):
            raise _Unclear(f"{document.where}, whose enabledPlugins the adapter cannot read")
        for plugin, value in enabled.items():
            if value is not False and not plugin.endswith(("@inline", "@skills-dir", "@synced")):
                return f"the plugin {plugin} enabled in {document.where}, whose hooks the adapter does not look up"
    return None


def _plugin_dirs(sources: set, options: Mapping[str, Any], extra: Mapping[str, Any], env: Mapping[str, str],
                 config: Path, cwd: Path, home: Path) -> Iterator[Path]:
    """The directories the CLI loads plugins from for this run, or finds them in."""
    if extra.get("plugin-url"):
        raise _Unclear("the `plugin-url` extra argument, whose plugin the adapter cannot read")
    for plugin in options.get("plugins") or []:
        yield cwd / plugin["path"]
    if extra.get("plugin-dir"):
        yield cwd / str(extra["plugin-dir"])
    for path in (env.get("CLAUDE_CODE_PLUGIN_DIRS") or "").split(os.pathsep):
        if path:
            yield home / path[1:].lstrip("/\\") if path.startswith("~") else cwd / path
    if "user" in sources:
        yield config / "skills"
        synced = config / "plugins" / "synced"
        yield from (synced / name for name in _names_in(synced))


def _hook_in_plugins(directories: Iterator[Path], tool_name: str) -> str | None:
    for directory in directories:
        if directory.is_file():
            raise _Unclear(f"the plugin {directory}, an archive the adapter does not open")
        # The directory is a plugin, or holds plugins.
        for root in (directory, *(directory / name for name in _names_in(directory))):
            for where, hooks in _plugin_hooks(root):
                if _covers(hooks, where, tool_name):
                    return where
    return None


def _plugin_hooks(root: Path) -> Iterator[tuple[str, Any]]:
    """Each ``hooks`` setting of the plugin at ``root``: hooks/hooks.json, and those its manifest gives or names."""
    files = [root / "hooks" / "hooks.json"]
    for manifest in _document(root / ".claude-plugin" / "plugin.json"):
        declared = manifest.values.get("hooks")
        for hooks in declared if isinstance(declared, list) else [declared]:
            if isinstance(hooks, str):
                files.append(root / hooks)
            else:
                yield manifest.where, hooks
    for path in files:
        for document in _document(path):
            if document.values.get("modules"):
                raise _Unclear(f"{document.where}, whose hooks are code the adapter cannot read")
            yield document.where, document.values.get("hooks")
