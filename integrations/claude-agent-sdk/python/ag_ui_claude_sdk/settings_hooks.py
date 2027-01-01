"""Whether a PreToolUse hook or an ``ask`` rule the Claude CLI loads for a run may apply to a tool.

The Claude CLI runs all PreToolUse hooks of a call at once, so a hook the
adapter installs cannot wait for one of the CLI's own, nor see its answer. And
when the adapter's hook defers a call, the CLI passes over an ``ask``
permission rule for it: nobody is asked. ``settings_hook_covering`` finds such
a hook or rule before a run starts. It reads what the CLI (checked against
2.1.350) reads for the run:

- the user, project and local settings files ``setting_sources`` loads;
- the ``settings`` option, a file or inline JSON;
- managed settings: the system directory's files, macOS managed preferences,
  the Windows registry, the CLI's saved copy of server-managed settings, and
  the ``managed-settings`` extra argument;
- plugins: given in ``plugins``, listed in ``CLAUDE_CODE_PLUGIN_DIRS``, kept in
  the user's or the project's skills directory, or enabled in any of the
  settings above;
- the frontmatter of skills, slash commands and subagents: the user's, the
  project's (and those of added directories), managed ones, plugins' skills,
  and subagents given as JSON.

Rules are in the settings only, not in plugins or frontmatter, and turning
hooks off leaves them in force. A managed ``allowManagedPermissionRulesOnly``
counts like an ``ask`` rule.

It errs towards a match: a source that is there but cannot be read or
understood counts as one, and a missing file is no source.
"""

import fnmatch
import json
import os
import plistlib
import re
import stat
import sys
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from .frontmatter_hooks import (
    DEFINITION_DIRECTORIES,
    Budget,
    declared_hooks,
    definition_files,
    leads_nowhere,
    markdown_files,
    nested_skill_files,
    skill_files,
)
from .frontmatter_hooks import Unclear as _Unclear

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


@dataclass(frozen=True)
class _Settings:
    where: str
    values: dict
    #: Whether the CLI is sure to apply it, once it is there. The saved copy of
    #: server-managed settings is not used with an API key or another endpoint,
    #: say, and settings the host passes as managed ones yield to an
    #: administrator's.
    in_force: bool = True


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


def rule_covers(rule: str, tool_name: str) -> bool:
    """Whether an ``ask`` permission rule may apply to the MCP tool ``tool_name``.

    The CLI matches a rule's tool name whole, ``*`` standing for any text, and
    takes ``mcp__<server>`` for all of a server's tools. What a rule adds in
    parentheses only narrows it, so it is not read. A rule the CLI ignores over
    its form counts when it seems meant for the tool: any character a tool name
    cannot have stands for any text too, and names may be listed with ``,`` or ``|``.
    """
    server = tool_name.rpartition("__")[0]
    patterns = [re.sub(r"[^a-z0-9_-]+", "*", name.strip().lower()) for name in re.split(r"[,|]", rule.partition("(")[0])]
    return any(fnmatch.fnmatchcase(name.lower(), pattern) for pattern in patterns for name in (tool_name, server))


def settings_hook_covering(options: Mapping[str, Any], tool_name: str) -> str | None:
    """What in the run's Claude configuration may run a PreToolUse hook for ``tool_name``, or ask before it runs.

    None when nothing does.

    ``options`` are ``ClaudeAgentOptions`` fields. The answer names the source,
    for a log line. Reads files, so call it off the event loop.
    """
    try:
        return _find(options, tool_name)
    except _Unclear as unclear:
        return str(unclear)
    except (OSError, ValueError, TypeError, AttributeError, RecursionError) as error:
        return f"the Claude configuration, which could not be checked ({type(error).__name__}: {error})"


def _find(options: Mapping[str, Any], tool_name: str) -> str | None:
    env = {**os.environ, **(options.get("env") or {})}
    extra = options.get("extra_args") or {}
    cwd = Path(os.path.realpath(options.get("cwd") or os.getcwd()))
    home = Path(env.get("USERPROFILE" if sys.platform == "win32" else "HOME") or Path.home())
    config = cwd / (env.get("CLAUDE_CONFIG_DIR") or home / ".claude")
    sources = _file_sources(options, extra)

    managed = _managed_sources(config, extra)
    documents = [document for source in managed for document in source]
    for document in documents:
        if document.values.get("policyHelper") is not None:
            return f"{document.where}, whose policyHelper decides the managed settings"
    own = [*_file_settings(sources, config, cwd, env), *_option_settings(options, extra, cwd)]
    # Rules apply whatever turns hooks off, and so do moved settings, which may hold rules.
    return (_hook_covering(managed, own, sources, options, extra, env, config, cwd, home, tool_name)
            or _ask_rule_in([*documents, *own], tool_name) or _managed_rules_only_in(documents)
            or _moving_in([*documents, *own]))


def _hook_covering(managed: list[list[_Settings]], own: list[_Settings], sources: set, options: Mapping[str, Any],
                   extra: Mapping[str, Any], env: Mapping[str, str], config: Path, cwd: Path, home: Path,
                   tool_name: str) -> str | None:
    documents = [document for source in managed for document in source]

    def managed_value(key: str) -> Any:
        # With several managed sources the CLI may take the key from another
        # one than the adapter would, and it may not apply one that is not
        # sure to be in force. Then no key is taken to turn hooks off.
        return _last_value(managed[0], key) if len(managed) == 1 and managed[0][0].in_force else None

    if managed_value("disableAllHooks") is True:
        return None
    # Managed hooks, and hooks of plugins managed settings enable, run whatever the other settings say.
    found = _hook_in(documents, tool_name) or _enabled_plugin_in(documents)
    if found or managed_value("allowManagedHooksOnly") is True:
        return found

    # A managed value outranks the others'. When it turns hooks off as well, they are off either way.
    disabling = None if any(document.values.get("disableAllHooks", True) is not True for document in documents) else _disabling(own)
    # The CLI drops a settings document with a value it finds invalid, and its
    # disableAllHooks with it. So other sources' hooks count as off only when
    # the document holds nothing else that could be invalid: at most a
    # $schema, which the CLI takes when it is any text.
    if (disabling is not None and set(disabling.values) <= {"$schema", "disableAllHooks"}
            and isinstance(disabling.values.get("$schema", ""), str)):
        return None
    only_plugins = managed_value("strictPluginOnlyCustomization")
    locked = only_plugins is True or isinstance(only_plugins, list) and "hooks" in only_plugins
    if not locked:
        found = _hook_in([document for document in own if document is not disabling], tool_name)
    added = _added_directories(options, extra, cwd)
    budget = Budget()
    return (found or _enabled_plugin_in([*own, *(_added_settings(added) if sources else ())])
            or _hook_in_plugins(_plugin_dirs(sources, options, extra, env, config, cwd, home), tool_name, budget)
            # Managed skills, commands and subagents keep their hooks under that lock.
            or _hook_in_files(definition_files(_system_settings_dir() / ".claude", budget), tool_name, budget)
            or (None if locked else
                _hook_in_agents(options, extra, cwd, tool_name)
                or _hook_in_files(_own_definitions(sources, own, added, env, config, cwd, home, budget), tool_name, budget)))


# ── reading ──

def _bytes_of(path: Path) -> bytes | None:
    """The file's contents; None when there is no such file."""
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            raise _Unclear(f"{path}, which is not a regular file")
        return path.read_bytes()
    except (OSError, ValueError) as error:
        if leads_nowhere(error):
            return None
        raise _Unclear(f"{path}, which could not be read ({type(error).__name__})") from error


def _kind_of(path: Path) -> int:
    """The file type bits of what is at ``path``, links followed; 0 when there is nothing.

    ``Path.is_dir()`` would take any error for "nothing" from Python 3.14 on.
    """
    try:
        return stat.S_IFMT(path.stat().st_mode)
    except OSError as error:
        if leads_nowhere(error):
            return 0
        raise _Unclear(f"{path}, which could not be checked ({type(error).__name__})") from error


def _names_in(directory: Path) -> list[str]:
    """The directory's entries that are not hidden, sorted; none when there is no such directory."""
    try:
        return sorted(name for name in os.listdir(directory) if not name.startswith("."))
    except OSError as error:
        if leads_nowhere(error):
            return []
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
    # A .git that leads nowhere, such as a broken link, is none to the CLI either.
    root, kind = next(((directory, kind) for directory in (cwd, *cwd.parents)
                       if (kind := _kind_of(directory / ".git")) in (stat.S_IFDIR, stat.S_IFREG)), (None, 0))
    if root is None:
        return []
    if kind == stat.S_IFDIR:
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


def _added_directories(options: Mapping[str, Any], extra: Mapping[str, Any], cwd: Path) -> list[Path]:
    return [cwd / directory for directory in [*(options.get("add_dirs") or []), extra.get("add-dir")] if directory]


def _added_settings(directories: list[Path]) -> Iterator[_Settings]:
    """The settings files of added directories, of which the CLI takes the enabled plugins but no hooks."""
    for directory in directories:
        for name in ("settings.json", "settings.local.json"):
            yield from _document(directory / ".claude" / name)


def _managed_sources(config: Path, extra: Mapping[str, Any]) -> list[list[_Settings]]:
    """The managed settings on this machine, by source; a source setting nothing is left out."""
    system = _system_settings_dir()
    drop_ins = system / "managed-settings.d"
    files = [system / "managed-settings.json",
             *(drop_ins / name for name in _names_in(drop_ins) if name.endswith(".json"))]
    given = str(extra.get("managed-settings") or "").strip()
    unsure = [list(_document(config / "remote-settings.json")),
              [_parsed(given, "the `managed-settings` extra argument")] if given else []]
    sources = [[document for path in files for document in _document(path)], *_managed_by_os(),
               *([replace(document, in_force=False) for document in source] for source in unsure)]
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


def _moving_in(documents: list[_Settings]) -> str | None:
    """A document whose ``env`` moves where the CLI looks for settings or plugins."""
    for document in documents:
        variables = document.values.get("env")
        moved = [name for name in _LOCATION_VARIABLES if isinstance(variables, dict) and name in variables]
        if moved:
            return f"{document.where}, whose env sets {moved[0]} and so may load other settings or plugins"
    return None


# ── permission rules ──

def _ask_rule_in(documents: list[_Settings], tool_name: str) -> str | None:
    """An ``ask`` rule that may apply to ``tool_name``; one beside it that allows the tool does not outrank it."""
    for document in documents:
        permissions = document.values.get("permissions") or {}
        rules = (permissions.get("ask") or []) if isinstance(permissions, dict) else None
        if not isinstance(rules, list) or not all(isinstance(rule, str) for rule in rules):
            raise _Unclear(f"{document.where}, whose permissions the adapter cannot read")
        for rule in rules:
            if rule_covers(rule, tool_name):
                return f"the `ask` rule {rule} in {document.where}"
    return None


def _managed_rules_only_in(managed: list[_Settings]) -> str | None:
    """A managed document that may leave only managed permission rules in force.

    The CLI then drops the adapter's ``allowed_tools`` entry for send_file too,
    so the tool needs approval without any ``ask`` rule. Whether a managed rule
    allows it after all is not worked out, nor which managed source prevails.
    """
    for document in managed:
        if document.values.get("allowManagedPermissionRulesOnly") not in (None, False):
            return f"{document.where}, whose allowManagedPermissionRulesOnly may leave send_file needing approval"
    return None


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
    if "project" in sources:
        yield cwd / ".claude" / "skills"


def _hook_in_plugins(directories: Iterator[Path], tool_name: str, budget: Budget) -> str | None:
    for directory in directories:
        if directory.is_file():
            raise _Unclear(f"the plugin {directory}, an archive the adapter does not open")
        # The directory is a plugin, or holds plugins.
        for root in (directory, *(directory / name for name in _names_in(directory))):
            for where, hooks in _plugin_hooks(root):
                if _covers(hooks, where, tool_name):
                    return where
            found = _hook_in_files(_plugin_skills(root, budget), tool_name, budget)
            if found:
                return found
    return None


def _plugin_skills(root: Path, budget: Budget) -> Iterator[Path]:
    """The skills of the plugin at ``root``. The CLI takes no hooks from its other commands or its subagents."""
    skills, commands = [root / "skills"], [root / "commands"]
    for manifest in _document(root / ".claude-plugin" / "plugin.json"):
        for key, directories in (("skills", skills), ("commands", commands)):
            declared = manifest.values.get(key)
            if key == "commands" and isinstance(declared, dict):
                continue  # single commands
            for path in declared if isinstance(declared, list) else [declared]:
                if isinstance(path, str):
                    directories.append(root / path)
                elif path is not None:
                    raise _Unclear(f"{manifest.where}, whose {key} the adapter cannot read")
    yield root / "SKILL.md"
    for directory in skills:
        yield directory / "SKILL.md"
        yield from skill_files(directory, budget)
    for directory in commands:
        yield from (path for path in markdown_files(directory, budget) if path.name.lower() == "skill.md")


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


# ── skills, commands and subagents ──

def _hook_in_files(paths: Iterator[Path], tool_name: str, budget: Budget) -> str | None:
    return next((str(path) for path in paths if _covers(declared_hooks(path, budget), str(path), tool_name)), None)


def _hook_in_agents(options: Mapping[str, Any], extra: Mapping[str, Any], cwd: Path, tool_name: str) -> str | None:
    """A subagent given in the ``agents`` option, or as JSON in the ``agents`` extra argument, with such a hook.

    ``AgentDefinition`` has no ``hooks`` in SDK 0.2.197, but the SDK passes on
    what a subclass adds.
    """
    given = [("the `agents` option", {name: agent if isinstance(agent, dict) else {"hooks": getattr(agent, "hooks", None)}
                                      for name, agent in (options.get("agents") or {}).items()})]
    text = str(extra.get("agents") or "").strip()
    documents = [_parsed(text, "the `agents` extra argument")] if text.startswith("{") else _document(cwd / text) if text else ()
    given += [(document.where, document.values) for document in documents]
    for where, agents in given:
        for name, agent in agents.items():
            if not isinstance(agent, dict):
                raise _Unclear(f"{where}, whose {name} is not a JSON object")
            if _covers(agent.get("hooks"), where, tool_name):
                return f"the subagent {name} in {where}"
    return None


def _own_definitions(sources: set, own: list[_Settings], added: list[Path], env: Mapping[str, str], config: Path,
                     cwd: Path, home: Path, budget: Budget) -> Iterator[Path]:
    """The user's and the project's skills, commands and subagents, for the sources the run loads.

    A project subagent's hooks run only in a folder the user has trusted.
    That is not looked up: they count either way.
    """
    if "user" in sources:
        yield from definition_files(config, budget)
    if "project" not in sources:
        return
    for directory in [*_project_directories(cwd, home), *added, *_listed_directories(own, cwd, home)]:
        yield from definition_files(directory / ".claude", budget)
    roots = _repository_roots(cwd)
    if len(roots) == 2:
        # A linked worktree without one of the directories uses the main checkout's.
        missing = [kind for kind in DEFINITION_DIRECTORIES if not (roots[0] / ".claude" / kind).is_dir()]
        yield from definition_files(roots[1] / ".claude", budget, missing)
    yield from nested_skill_files(cwd, env, bool(roots), budget)


def _project_directories(cwd: Path, home: Path) -> Iterator[Path]:
    """``cwd`` and the directories above it, up to the repository's root, and always short of the home directory."""
    root = next(iter(_repository_roots(cwd)), None)
    for directory in (cwd, *cwd.parents):
        if directory == home:
            return
        yield directory
        if directory == root:
            return


def _listed_directories(own: list[_Settings], cwd: Path, home: Path) -> Iterator[Path]:
    """What ``permissions.additionalDirectories`` lists in local settings, the only ones the CLI treats as added."""
    for document in own:
        permissions = document.values.get("permissions")
        listed = permissions.get("additionalDirectories") if isinstance(permissions, dict) else None
        if Path(document.where).name == "settings.local.json" and isinstance(listed, list):
            for path in listed:
                if isinstance(path, str):
                    yield home / path[1:].lstrip("/\\") if path.startswith("~") else cwd / path
