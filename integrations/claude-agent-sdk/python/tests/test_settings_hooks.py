"""When a PreToolUse hook or an ``ask`` rule Claude loads may apply to send_file, no ``path`` is offered.

What each case expects the CLI to load was checked against the bundled one
(2.1.350): which files, which hooks and rules, and what turns them off.
"""

import errno
import json
import logging
import os
import plistlib
import subprocess
import sys
import threading
from dataclasses import dataclass
from typing import Any, cast

import pytest
from claude_agent_sdk import AgentDefinition

import ag_ui_claude_sdk.adapter as adapter_module
from ag_ui_claude_sdk import frontmatter_hooks, settings_hooks

from .test_openbot_files import (
    RUN,
    SEND,
    SEND_FILE_UPLOADS,
    openbot_adapter,
    run_adapter,
)

#: The real lookup, taken before conftest points it elsewhere.
SYSTEM_SETTINGS_DIR = settings_hooks._system_settings_dir
OFFERED = adapter_module._SEND_FILE_PATH_OFFERED
OFF = {"disableAllHooks": True}


def hooks(matcher: object = SEND):
    return {"PreToolUse": [{"matcher": matcher, "hooks": [{"type": "command", "command": "exit 2"}]}]}


def hooked(matcher: object = SEND, **more):
    return {"hooks": hooks(matcher), **more}


def asks(*rules: object, **more):
    return {"permissions": {"ask": list(rules) or [SEND]}, **more}


def write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content if isinstance(content, str) else json.dumps(content))
    return path


@pytest.fixture
def workdir(tmp_path):
    root = tmp_path / "work"
    root.mkdir()
    return root


@pytest.fixture
def config(tmp_path, monkeypatch):
    directory = tmp_path / "config"
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(directory))
    # The CLI looks for project files in the directories above, short of the home directory.
    for home in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(home, os.path.realpath(tmp_path))
    monkeypatch.delenv("CLAUDE_CODE_PLUGIN_DIRS", raising=False)
    monkeypatch.delenv("CLAUDE_CODE_USE_COWORK_PLUGINS", raising=False)
    return directory


@pytest.fixture
def managed(tmp_path, monkeypatch):
    directory = tmp_path / "managed"
    monkeypatch.setattr(settings_hooks, "_system_settings_dir", lambda: directory)
    return directory


@pytest.fixture
def why_off(config, workdir, make_input, caplog):
    """Build a run's options and give the logged reason send_file got no path; None when it got one."""
    def build(**options):
        adapter = openbot_adapter(options={"cwd": str(workdir), **options})
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk"):
            built = adapter.build_options(make_input(tools=[SEND_FILE_UPLOADS], forwarded_props={"openbotRun": RUN}))
        warnings = [record.getMessage() for record in caplog.records if "without `path`" in record.getMessage()]
        if getattr(built, OFFERED):
            assert warnings == []
            return None
        [warning] = warnings
        return warning.split("Found in: ")[1]

    return build


# ── settings files ──

FILES = {"user": "config/settings.json", "project": "work/.claude/settings.json", "local": "work/.claude/settings.local.json"}


@pytest.mark.parametrize("source", FILES)
def test_a_hook_in_a_settings_file_the_run_loads_turns_path_off(why_off, tmp_path, source):
    path = write(tmp_path / FILES[source], hooked())
    others = [other for other in FILES if other != source]
    assert why_off(setting_sources=[source]) == str(path)
    assert why_off(setting_sources=others) is None
    # The adapter loads no settings files unless the host asks for them.
    assert why_off() is None


def test_unset_setting_sources_mean_every_file(why_off, tmp_path, make_input):
    path = write(tmp_path / FILES["user"], hooked())
    adapter = openbot_adapter(options={"cwd": str(tmp_path / "work")})
    inp = make_input(tools=[SEND_FILE_UPLOADS], forwarded_props={"openbotRun": RUN})
    assert getattr(adapter.build_options(inp, profile_options={}), OFFERED)
    assert not getattr(adapter.build_options(inp, profile_options={"setting_sources": None}), OFFERED)
    assert why_off(extra_args={"setting-sources": "user"}) == str(path)


def test_missing_settings_files_are_no_source(why_off):
    assert why_off(setting_sources=["user", "project", "local"]) is None


def test_the_users_file_follows_the_runs_environment(why_off, tmp_path):
    elsewhere = write(tmp_path / "elsewhere" / "settings.json", hooked())
    at_home = write(tmp_path / "home" / ".claude" / "settings.json", hooked())
    assert why_off(setting_sources=["user"], env={"CLAUDE_CONFIG_DIR": str(elsewhere.parent)}) == str(elsewhere)
    home = "USERPROFILE" if sys.platform == "win32" else "HOME"
    assert why_off(setting_sources=["user"], env={"CLAUDE_CONFIG_DIR": "", home: str(tmp_path / "home")}) == str(at_home)


def test_local_settings_at_the_repository_root_count(why_off, tmp_path, workdir):
    (workdir / ".git").mkdir()
    (workdir / "sub").mkdir()
    path = write(workdir / ".claude" / "settings.local.json", hooked())
    assert why_off(cwd=str(workdir / "sub"), setting_sources=["local"]) == os.path.realpath(path)
    # The project file is read from the working directory only.
    write(workdir / ".claude" / "settings.json", hooked())
    assert why_off(cwd=str(workdir / "sub"), setting_sources=["project"]) is None


def test_local_settings_of_a_linked_worktrees_main_checkout_count(why_off, tmp_path, workdir):
    git_dir = workdir / ".git" / "worktrees" / "linked"
    write(git_dir / "commondir", "../..\n")
    write(tmp_path / "linked" / ".git", f"gitdir: {git_dir}\n")
    path = write(workdir / ".claude" / "settings.local.json", hooked())
    assert why_off(cwd=str(tmp_path / "linked"), setting_sources=["local"]) == os.path.realpath(path)


@pytest.mark.parametrize("content, says", [
    ("{not json", "could not be parsed as JSON"),
    ("[]", "is not a JSON object"),
    ({"hooks": []}, "not in a form"),
    ({"hooks": {"PreToolUse": {}}}, "not in a form"),
    ({"hooks": {"PreToolUse": ["x"]}}, "not in a form"),
    ({"hooks": {"PreToolUse": [{"matcher": "Bash"}]}}, "not in a form"),
    ({"env": {"CLAUDE_CONFIG_DIR": "/elsewhere"}}, "whose env sets CLAUDE_CONFIG_DIR"),
    ({"env": {"CLAUDE_CODE_PLUGIN_DIRS": "/plugins"}}, "whose env sets CLAUDE_CODE_PLUGIN_DIRS"),
])
def test_a_settings_file_the_adapter_cannot_make_out_turns_path_off(why_off, tmp_path, content, says):
    path = write(tmp_path / FILES["project"], content)
    reason = why_off(setting_sources=["project"])
    assert reason.startswith(str(path)) and says in reason


def test_a_settings_file_that_cannot_be_read_turns_path_off(why_off, tmp_path):
    path = tmp_path / FILES["project"]
    path.mkdir(parents=True)
    assert "is not a regular file" in why_off(setting_sources=["project"])
    path.rmdir()
    write(path, {}).chmod(0)
    if os.access(path, os.R_OK):
        pytest.skip("this account reads any file")
    assert "could not be read (PermissionError)" in why_off(setting_sources=["project"])


@pytest.mark.parametrize("content", [
    "", {}, {"model": "x"}, {"hooks": {}}, {"hooks": {"PostToolUse": hooks()["PreToolUse"]}},
    {"hooks": {"PreToolUse": [{"matcher": SEND, "hooks": []}]}}, "\ufeff{}",
])
def test_settings_without_a_pre_tool_use_hook_keep_path(why_off, tmp_path, content):
    write(tmp_path / FILES["project"], content)
    assert why_off(setting_sources=["project"]) is None


# ── matchers ──

@pytest.mark.parametrize("matcher, off", [
    ("", True), ("*", True), (SEND, True), (f"Bash|{SEND}", True), (f"Bash, {SEND}", True), ("mcp__ag_ui__.*", True),
    ("mcp__.*__send_file", True), ("[", True), (None, True),
    ("Bash", False), ("Bash|Write", False), ("send_file", False), ("mcp__ag_ui", False), ("^Bash", False),
])
def test_which_matchers_turn_path_off(why_off, matcher, off):
    assert (why_off(settings=json.dumps(hooked(matcher))) == "the `settings` option") is off


def test_a_hook_without_a_matcher_turns_path_off(why_off):
    settings = {"hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": "exit 2"}]}]}}
    assert why_off(settings=json.dumps(settings)) == "the `settings` option"


# ── the settings option ──

def test_the_settings_option_counts_inline_and_as_a_file(why_off, workdir):
    path = write(workdir / "extra.json", hooked())
    assert why_off(settings=json.dumps(hooked())) == "the `settings` option"
    assert why_off(settings="extra.json") == os.path.realpath(path)
    assert why_off(settings=str(path)) == str(path)
    assert why_off(extra_args={"settings": json.dumps(hooked())}) == "the `settings` extra argument"
    assert why_off(settings='{"permissions": {}}') is None
    assert "could not be parsed" in why_off(settings='{"hooks": ')


# ── turning hooks off ──

def test_disable_all_hooks_keeps_path(why_off, tmp_path):
    write(tmp_path / FILES["user"], hooked())
    everything = ["user", "project", "local"]
    assert why_off(setting_sources=everything, settings=json.dumps(OFF)) is None
    # Beside its own hooks too.
    assert why_off(settings=json.dumps(hooked(**OFF))) is None


def test_disable_all_hooks_that_may_not_hold_turns_path_off(why_off, tmp_path):
    user = write(tmp_path / FILES["user"], OFF)
    option = json.dumps(hooked())
    assert why_off(setting_sources=["user"], settings=option) is None
    # A file that comes later sets it back.
    project = write(tmp_path / FILES["project"], {"disableAllHooks": False})
    assert why_off(setting_sources=["user", "project"], settings=option) == "the `settings` option"
    project.unlink()
    # Not a boolean: the CLI does not take it.
    write(user, {"disableAllHooks": "true"})
    assert why_off(setting_sources=["user"], settings=option) == "the `settings` option"
    # The CLI drops a whole document over a value it finds invalid.
    write(user, {**OFF, "permissions": "nonsense"})
    assert why_off(setting_sources=["user"], settings=option) == "the `settings` option"


@pytest.mark.parametrize("schema, off", [
    ('"https://json.schemastore.org/claude-code-settings.json"', False), ('"any text"', False), ('""', False),
    ("5", True), ("null", True), ("{}", True), ("1e999", True),
    ("NaN", True), ("Infinity", True), ("-Infinity", True),
])
def test_disable_all_hooks_beside_a_schema_the_cli_rejects_turns_path_off(why_off, tmp_path, schema, off):
    user = write(tmp_path / FILES["user"], hooked())
    write(tmp_path / FILES["project"], f'{{"$schema": {schema}, "disableAllHooks": true}}')
    reason = why_off(setting_sources=["user", "project"])
    assert (reason is not None) is off
    if schema in ("5", "null", "{}", "1e999"):
        assert reason == str(user)


@pytest.mark.parametrize("number", ["NaN", "Infinity", "-Infinity"])
def test_a_number_json_does_not_have_turns_path_off(why_off, tmp_path, managed, number):
    # The CLI drops such a file, or does not start over it (managed settings, the `settings` option).
    path = write(tmp_path / FILES["project"], f'{{"cleanupPeriodDays": {number}}}')
    assert why_off(setting_sources=["project"]) == f"{path}, which could not be parsed as JSON"
    assert "could not be parsed" in why_off(settings=f'{{"x": {number}}}')
    write(managed / "managed-settings.json", f'{{"x": {number}, "disableAllHooks": true}}')
    assert "could not be parsed" in why_off()


# ── managed settings ──

def test_managed_settings_files_count(why_off, managed):
    base = write(managed / "managed-settings.json", hooked())
    assert why_off() == str(base)
    base.unlink()
    drop_in = write(managed / "managed-settings.d" / "10-hooks.json", hooked())
    assert why_off() == str(drop_in)
    # Only managed settings turn a managed hook off.
    assert why_off(settings=json.dumps(OFF)) == str(drop_in)
    write(base, OFF)
    assert why_off(settings=json.dumps(hooked())) is None
    drop_in.unlink()
    write(managed / "managed-settings.d" / "ignored.txt", hooked())
    write(managed / "managed-settings.d" / ".hidden.json", hooked())
    write(base, {})
    assert why_off() is None
    write(base, "{")
    assert "could not be parsed" in why_off()
    write(base, {"policyHelper": {"path": "/bin/helper"}})
    assert "policyHelper" in why_off()


@pytest.mark.parametrize("lock, off", [
    ({"allowManagedHooksOnly": True}, False), ({"allowManagedHooksOnly": False}, True),
    ({"strictPluginOnlyCustomization": True}, False), ({"strictPluginOnlyCustomization": ["hooks"]}, False),
    ({"strictPluginOnlyCustomization": ["skills"]}, True),
])
def test_a_managed_lock_leaves_only_managed_hooks(why_off, managed, config, lock, off):
    settings = json.dumps(hooked())
    write(managed / "managed-settings.json", lock)
    assert (why_off(settings=settings) == "the `settings` option") is off
    # Not when another managed source may be the one the CLI follows.
    write(config / "remote-settings.json", {"model": "x"})
    assert why_off(settings=settings) == "the `settings` option"
    # Nor when a drop-in sets it back.
    (config / "remote-settings.json").unlink()
    write(managed / "managed-settings.d" / "z.json", {key: False for key in lock})
    assert why_off(settings=settings) == "the `settings` option"


def test_a_lock_outside_managed_settings_changes_nothing(why_off):
    assert why_off(settings=json.dumps(hooked(allowManagedHooksOnly=True))) == "the `settings` option"


def test_saved_server_managed_settings_count(why_off, config):
    path = write(config / "remote-settings.json", hooked())
    assert why_off() == str(path)
    write(path, asks())
    assert why_off() == f"the `ask` rule {SEND} in {path}"


@pytest.mark.parametrize("given", ["saved", "extra-argument"])
@pytest.mark.parametrize("lock", [
    {"disableAllHooks": True}, {"allowManagedHooksOnly": True}, {"strictPluginOnlyCustomization": True},
    {"strictPluginOnlyCustomization": ["hooks"]},
])
def test_a_lock_in_managed_settings_the_cli_may_not_apply_turns_no_hook_off(why_off, managed, config, lock, given):
    options: dict = {"setting_sources": ["user"]}
    if given == "saved":
        write(config / "remote-settings.json", lock)
    else:
        options["extra_args"] = {"managed-settings": json.dumps(lock)}
    assert why_off(settings=json.dumps(hooked()), **options) == "the `settings` option"
    path = write(config / KINDS["command"], definition())
    assert why_off(**options) == str(path)
    # Hooks the run's own settings turn off are off either way.
    assert why_off(settings=json.dumps(OFF), **options) is None
    # Nor does it hide another managed document's hooks or rules.
    base = write(managed / "managed-settings.json", hooked())
    assert why_off(settings=json.dumps(OFF), **options) == str(base)
    write(base, asks())
    assert why_off(settings=json.dumps(OFF), **options) == f"the `ask` rule {SEND} in {base}"


def test_managed_settings_that_keep_hooks_on_outrank_the_runs_own(why_off, managed):
    write(managed / "managed-settings.json", {"disableAllHooks": False})
    assert why_off(settings=json.dumps(hooked(**OFF))) == "the `settings` option"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS managed preferences")
def test_macos_managed_preferences_count(why_off, tmp_path, monkeypatch):
    monkeypatch.setattr(settings_hooks, "_MANAGED_PREFERENCES", tmp_path)
    path = tmp_path / "com.anthropic.claudecode.plist"
    path.write_bytes(plistlib.dumps(hooked()))
    assert why_off() == str(path)
    path.write_bytes(b"not a plist")
    assert "could not be parsed" in why_off()


@pytest.mark.parametrize("platform, directory", [
    ("darwin", "/Library/Application Support/ClaudeCode"), ("linux", "/etc/claude-code"),
])
def test_the_managed_directory_is_the_systems(monkeypatch, platform, directory):
    monkeypatch.setattr(sys, "platform", platform)
    assert str(SYSTEM_SETTINGS_DIR()) == directory


# ── `ask` permission rules ──

@pytest.mark.parametrize("source", FILES)
def test_an_ask_rule_in_a_settings_file_the_run_loads_turns_path_off(why_off, tmp_path, source):
    path = write(tmp_path / FILES[source], asks())
    others = [other for other in FILES if other != source]
    assert why_off(setting_sources=[source]) == f"the `ask` rule {SEND} in {path}"
    assert why_off(setting_sources=others) is None
    assert why_off() is None
    # Turning hooks off leaves the rule in force, and an allow rule or an allowed tool does not outrank it.
    assert why_off(setting_sources=[source], settings=json.dumps(OFF))
    write(path, {"permissions": {"ask": [SEND], "allow": [SEND]}, **OFF})
    assert why_off(setting_sources=[source], allowed_tools=[SEND], permission_mode="bypassPermissions")


def test_an_ask_rule_in_the_settings_options_turns_path_off(why_off, workdir):
    path = write(workdir / "extra.json", asks())
    rule = f"the `ask` rule {SEND} in "
    assert why_off(settings=json.dumps(asks())) == rule + "the `settings` option"
    assert why_off(settings=str(path)) == rule + str(path)
    assert why_off(extra_args={"settings": json.dumps(asks())}) == rule + "the `settings` extra argument"
    assert why_off(extra_args={"managed-settings": json.dumps(asks())}) == rule + "the `managed-settings` extra argument"
    assert "could not be parsed" in why_off(extra_args={"managed-settings": "{"})


@pytest.mark.parametrize("lock", [
    OFF, {"allowManagedHooksOnly": True}, {"strictPluginOnlyCustomization": True}, {"allowManagedPermissionRulesOnly": False},
])
def test_managed_locks_leave_ask_rules_counted(why_off, managed, lock):
    base = write(managed / "managed-settings.json", lock)
    assert why_off() is None
    assert why_off(settings=json.dumps(asks())) == f"the `ask` rule {SEND} in the `settings` option"
    write(base, asks(**lock))
    assert why_off() == f"the `ask` rule {SEND} in {base}"


@pytest.mark.parametrize("source", ["file", "drop-in", "cached", "extra-argument"])
@pytest.mark.parametrize("value, off", [(True, True), ("true", True), (1, True), (False, False), (None, False)])
def test_managed_rules_only_turns_path_off(why_off, managed, tmp_path, source, value, off):
    # The CLI drops the adapter's allowed_tools entry for send_file then, so the tool needs approval without any ask rule.
    lock = {"allowManagedPermissionRulesOnly": value, "permissions": {"allow": [SEND]}, **OFF}
    extra = {}
    if source == "extra-argument":
        extra["extra_args"] = {"managed-settings": json.dumps(lock)}
        where = "the `managed-settings` extra argument"
    else:
        where = write({"file": managed / "managed-settings.json", "drop-in": managed / "managed-settings.d" / "10.json",
                       "cached": tmp_path / FILES["user"].replace("settings.json", "remote-settings.json")}[source], lock)
    assert why_off(**extra) == (f"{where}, whose allowManagedPermissionRulesOnly may leave send_file needing approval"
                                if off else None)


def test_managed_rules_only_counts_beside_another_managed_source_that_says_no(why_off, managed):
    write(managed / "managed-settings.json", {"allowManagedPermissionRulesOnly": False})
    assert why_off(extra_args={"managed-settings": json.dumps({"allowManagedPermissionRulesOnly": True})})


@pytest.mark.parametrize("rule, off", [
    (SEND, True), ("mcp__ag_ui", True), ("mcp__ag_ui__*", True), ("mcp__ag_ui__send_*", True), ("mcp__*", True), ("*", True),
    ("mcp__*__send_file", True), ("*send_file", True), ("mcp__ag_*", True), ("**", True), ("*(*)", True),
    # The CLI ignores these over their form, which seems meant for send_file.
    (f"{SEND}(path:*)", True), (f"{SEND}(*)", True), (f"{SEND}(", True), ("mcp__ag_ui(*)", True), (f" {SEND} ", True),
    (f"Bash, {SEND}", True), (f"Bash|{SEND}", True), (SEND.upper(), True), ("mcp__ag_ui__send_fil?", True),
    ("^mcp__.*", True), ("mcp__a*_ui", True), ("mcp__ag.ui__send_file", True),
    ("Bash(git push:*)", False), ("Bash", False), ("Bash *", False), (f"Bash({SEND})", False), ("Read(./.env)", False),
    ("WebFetch(domain:example.com)", False), ("B*", False), ("mcp__other", False), ("mcp__other__*", False),
    ("mcp__ag_ui__send", False), ("mcp__ag_ui__other", False), ("mcp__ag", False), ("send_file", False), ("", False),
])
def test_which_ask_rules_turn_path_off(why_off, rule, off):
    assert why_off(settings=json.dumps(asks("Edit", rule))) == (f"the `ask` rule {rule} in the `settings` option" if off else None)


def test_a_rule_of_many_wildcards_is_matched_quickly():
    assert not settings_hooks.rule_covers("*_" * 5_000 + "x", SEND)


@pytest.mark.parametrize("permissions, off", [
    ("nonsense", True), ([SEND], True), ({"ask": SEND}, True), ({"ask": [5]}, True), ({"ask": {SEND: True}}, True),
    (None, False), ({}, False), ({"ask": None}, False), ({"ask": []}, False), ({"allow": [SEND], "deny": ["Bash"]}, False),
])
def test_permissions_the_adapter_cannot_make_out_turn_path_off(why_off, tmp_path, permissions, off):
    path = write(tmp_path / FILES["project"], {"permissions": permissions})
    assert why_off(setting_sources=["project"]) == (f"{path}, whose permissions the adapter cannot read" if off else None)


def test_an_added_directorys_ask_rule_keeps_path(why_off, tmp_path):
    # The CLI takes no permission rules from there.
    write(tmp_path / "added" / ".claude" / "settings.json", asks())
    assert why_off(add_dirs=[str(tmp_path / "added")], setting_sources=["user", "project", "local"]) is None


def test_settings_that_move_the_configuration_turn_path_off_with_hooks_off_too(why_off, tmp_path):
    write(tmp_path / FILES["user"], {"env": {"CLAUDE_CONFIG_DIR": "/elsewhere"}})
    assert "whose env sets CLAUDE_CONFIG_DIR" in why_off(setting_sources=["user"], settings=json.dumps(OFF))


# ── plugins ──

@pytest.fixture
def plugin(tmp_path):
    write(tmp_path / "plugin" / ".claude-plugin" / "plugin.json", {"name": "plugin"})
    return tmp_path / "plugin"


@pytest.mark.parametrize("given", ["option", "environment", "parent-directory", "skills-directory", "extra-argument"])
def test_a_plugins_hook_turns_path_off(why_off, plugin, config, given):
    path = write(plugin / "hooks" / "hooks.json", hooked())
    options: dict = {
        "option": {"plugins": [{"type": "local", "path": str(plugin)}]},
        "environment": {"env": {"CLAUDE_CODE_PLUGIN_DIRS": str(plugin)}},
        "parent-directory": {"plugins": [{"type": "local", "path": str(plugin.parent)}]},
        "skills-directory": {"setting_sources": ["user"]},
        "extra-argument": {"extra_args": {"plugin-dir": str(plugin)}},
    }[given]
    if given == "skills-directory":
        path = config / "skills" / "plugin" / "hooks" / "hooks.json"
        write(path, hooked())
    assert why_off(**options) == str(path)
    if given != "skills-directory":
        assert why_off(settings=json.dumps(OFF), **options) is None
    write(path, hooked("Bash"))
    assert why_off(**options) is None


@pytest.mark.parametrize("declared", [hooks(), "./more.json", ["./more.json"], [hooks("Bash"), hooks()]])
def test_a_hook_a_plugins_manifest_declares_turns_path_off(why_off, plugin, declared):
    write(plugin / "more.json", hooked())
    write(plugin / ".claude-plugin" / "plugin.json", {"name": "plugin", "hooks": declared})
    assert why_off(plugins=[{"type": "local", "path": str(plugin)}])


def test_a_plugin_the_adapter_cannot_read_turns_path_off(why_off, plugin, tmp_path):
    options = {"plugins": [{"type": "local", "path": str(plugin)}]}
    assert why_off(**options) is None
    write(plugin / "hooks" / "hooks.json", {"modules": ["./register.js"]})
    assert "code the adapter cannot read" in why_off(**options)
    archive = write(tmp_path / "plugin.zip", "zip")
    assert "archive" in why_off(plugins=[{"type": "local", "path": str(archive)}])


def test_an_enabled_marketplace_plugin_turns_path_off(why_off, tmp_path, managed):
    enabled = json.dumps({"enabledPlugins": {"checks@team": True}})
    assert "the plugin checks@team enabled in the `settings` option" in why_off(settings=enabled)
    assert why_off(settings=json.dumps({"enabledPlugins": {"checks@team": False}})) is None
    # An added directory's settings enable plugins, once the run loads settings files.
    write(tmp_path / "added" / ".claude" / "settings.json", {"enabledPlugins": {"checks@team": True}, **hooked()})
    assert why_off(add_dirs=[str(tmp_path / "added")]) is None
    assert "checks@team" in why_off(add_dirs=[str(tmp_path / "added")], setting_sources=["project"])
    # A plugin managed settings enable runs its hooks whatever other settings say.
    write(managed / "managed-settings.json", {"enabledPlugins": {"checks@team": True}, "allowManagedHooksOnly": True})
    assert "checks@team" in why_off(settings=json.dumps(OFF))


# ── the frontmatter of skills, commands and subagents ──

KINDS = {"skill": "skills/report/SKILL.md", "command": "commands/report.md", "nested command": "commands/a/b/report.md",
         "subagent": "agents/report.md", "nested subagent": "agents/a/b/report.md"}


def definition(matcher: str | None = SEND, *, event="PreToolUse", more=""):
    """A skill, command or subagent with a hook for ``matcher``; without one when it is None."""
    hook = "" if matcher is None else (f"hooks:\n  {event}:\n    - matcher: {json.dumps(matcher)}\n"
                                       "      hooks:\n        - type: command\n          command: exit 2\n")
    return f"---\nname: report\ndescription: Sends reports\n{more}{hook}---\nSend the report.\n"


def git(directory):
    subprocess.run(["git", "init", "-q", str(directory)], check=True)


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("source, root", [("user", "config"), ("project", "work/.claude")])
def test_a_frontmatter_hook_the_run_could_load_turns_path_off(why_off, tmp_path, source, root, kind):
    path = write(tmp_path / root / KINDS[kind], definition())
    assert why_off(setting_sources=[source]) == str(path)
    assert why_off(setting_sources=[other for other in FILES if other != source]) is None
    # The adapter's default loads neither the user's nor the project's.
    assert why_off() is None
    assert why_off(setting_sources=[source], settings=json.dumps(OFF)) is None
    # A hook for another tool or event, or none, keeps path.
    for harmless in (definition("Bash|Write"), definition(event="PostToolUse"), definition(None)):
        write(path, harmless)
        assert why_off(setting_sources=[source]) is None


@pytest.mark.parametrize("rel", ["skills/report.md", "skills/a/report/SKILL.md", "commands/report.txt", "output-styles/report.md"])
def test_files_that_are_no_skill_command_or_subagent_are_not_read(why_off, tmp_path, rel):
    write(tmp_path / "config" / rel, definition())
    assert why_off(setting_sources=["user"]) is None


@pytest.mark.parametrize("kind", KINDS)
def test_project_definitions_above_the_working_directory_count_up_to_the_repositorys_root(why_off, workdir, kind):
    repository = workdir / "repository"
    (repository / "a" / "b").mkdir(parents=True)
    options = {"cwd": str(repository / "a" / "b"), "setting_sources": ["project"]}
    above = write(workdir / ".claude" / KINDS[kind], definition())
    assert why_off(**options) == os.path.realpath(above)
    # Outside the repository, it no longer counts.
    git(repository)
    assert why_off(**options) is None
    # Nor from the home directory up.
    path = write(repository / ".claude" / KINDS[kind], definition())
    assert why_off(**options) == os.path.realpath(path)
    home = "USERPROFILE" if sys.platform == "win32" else "HOME"
    assert why_off(**options, env={home: os.path.realpath(repository)}) is None


def test_a_git_entry_that_leads_nowhere_is_no_repository(why_off, workdir):
    (workdir / "sub").mkdir()
    (workdir / "sub" / ".git").symlink_to(workdir / "missing")
    path = write(workdir / ".claude" / KINDS["skill"], definition())
    assert why_off(cwd=str(workdir / "sub"), setting_sources=["project"]) == os.path.realpath(path)


@pytest.mark.parametrize("kind", ["skill", "command", "subagent"])
def test_a_linked_worktree_uses_the_main_checkouts_definitions_when_it_has_none(why_off, tmp_path, workdir, kind):
    git_dir = workdir / ".git" / "worktrees" / "linked"
    write(git_dir / "commondir", "../..\n")
    write(tmp_path / "linked" / ".git", f"gitdir: {git_dir}\n")
    path = write(workdir / ".claude" / KINDS[kind], definition())
    options = {"cwd": str(tmp_path / "linked"), "setting_sources": ["project"]}
    assert why_off(**options) == os.path.realpath(path)
    (tmp_path / "linked" / ".claude" / KINDS[kind].split("/")[0]).mkdir(parents=True)
    assert why_off(**options) is None


@pytest.mark.parametrize("kind", ["skill", "command", "subagent"])
def test_definitions_in_added_directories_count(why_off, tmp_path, kind):
    path = write(tmp_path / "added" / ".claude" / KINDS[kind], definition())
    added = str(tmp_path / "added")
    assert why_off(add_dirs=[added], setting_sources=["project"]) == str(path)
    assert why_off(extra_args={"add-dir": added}, setting_sources=["project"]) == str(path)
    assert why_off(add_dirs=[added], setting_sources=["user"]) is None
    # Listed in settings, only the project's local file adds one.
    listed = {"permissions": {"additionalDirectories": ["../added"]}}
    assert why_off(settings=json.dumps(listed), setting_sources=["project"]) is None
    write(tmp_path / FILES["local"], listed)
    assert os.path.realpath(why_off(setting_sources=["project", "local"])) == os.path.realpath(path)
    assert why_off(setting_sources=["local"]) is None


def test_skills_below_the_working_directory_count_unless_git_ignores_them(why_off, workdir):
    path = write(workdir / "build" / "app" / ".claude" / KINDS["skill"], definition())
    assert why_off(setting_sources=["project"]) == str(path)
    assert why_off(setting_sources=["user"]) is None
    write(workdir / ".gitignore", "build/\n")
    assert why_off(setting_sources=["project"]) == str(path)
    git(workdir)
    assert why_off(setting_sources=["project"]) is None
    # A tracked file in the ignored directory brings it back.
    write(workdir / "build" / "app" / "notes.md", "tracked")
    subprocess.run(["git", "add", "-f", "build/app/notes.md"], cwd=workdir, check=True)
    assert why_off(setting_sources=["project"]) == str(path)
    # The CLI loads no commands or subagents from there.
    path.unlink()
    for kind in ("command", "subagent"):
        write(workdir / "app" / ".claude" / KINDS[kind], definition())
    assert why_off(setting_sources=["project"]) is None


@pytest.mark.parametrize("git_answers", ["fails", "is missing", "hangs"])
def test_without_an_answer_from_git_ignored_directories_count(why_off, workdir, monkeypatch, git_answers):
    path = write(workdir / "build" / ".claude" / KINDS["skill"], definition())
    write(workdir / ".gitignore", "build/\n")
    git(workdir)
    assert why_off(setting_sources=["project"]) is None
    failure = {"fails": subprocess.CalledProcessError(128, "git"), "is missing": FileNotFoundError("git"),
               "hangs": subprocess.TimeoutExpired("git", 10)}[git_answers]

    def failing(*args, **kwargs):
        raise failure

    monkeypatch.setattr(frontmatter_hooks.subprocess, "run", failing)
    assert why_off(setting_sources=["project"]) == str(path)


def test_symbolic_links_are_followed_and_loops_end(why_off, tmp_path, config, workdir):
    path = write(tmp_path / "elsewhere" / "report" / "SKILL.md", definition())
    (config / "commands").mkdir(parents=True)
    (config / "commands" / "loop").symlink_to(config / "commands")
    (workdir / "loop").symlink_to(workdir)
    (workdir / "broken").symlink_to(workdir / "missing")
    assert why_off(setting_sources=["user", "project"]) is None
    (config / "skills").symlink_to(path.parent.parent)
    assert why_off(setting_sources=["user"]) == str(config / "skills" / "report" / "SKILL.md")
    (config / "skills").unlink()
    (workdir / "linked").symlink_to(tmp_path / "nested")
    nested = write(tmp_path / "nested" / ".claude" / KINDS["skill"], definition())
    assert os.path.realpath(why_off(setting_sources=["project"])) == os.path.realpath(nested)


@pytest.mark.parametrize("error, off", [
    (errno.EIO, True), (errno.EPERM, True), (errno.ESTALE, True),
    (errno.ENOENT, False), (errno.ENOTDIR, False), (errno.ELOOP, False), (errno.EACCES, False),
])
def test_only_an_error_the_cli_meets_too_lets_a_directory_be_skipped(why_off, workdir, monkeypatch, error, off):
    path = write(workdir / ".claude" / KINDS["command"], definition())
    real_stat = os.stat

    def failing(name, *args, **kwargs):
        if name == str(path.parent):
            raise OSError(error, "simulated")
        return real_stat(name, *args, **kwargs)

    monkeypatch.setattr(os, "stat", failing)
    kind = type(OSError(error, "simulated")).__name__
    assert why_off(setting_sources=["project"]) == (f"{path.parent}, which could not be checked ({kind})" if off else None)

    class Entry:
        path = "linked"

        def is_dir(self):
            raise OSError(error, "simulated")

    if off:
        with pytest.raises(frontmatter_hooks.Unclear, match="linked, which could not be checked"):
            frontmatter_hooks._is_directory(cast(Any, Entry()))
    else:
        assert frontmatter_hooks._is_directory(cast(Any, Entry())) is False


def test_an_error_on_the_repositorys_git_entry_turns_path_off(why_off, workdir, monkeypatch):
    git(workdir)
    real_stat = os.stat

    def failing(name, *args, **kwargs):
        if str(name) == os.path.join(os.path.realpath(workdir), ".git"):
            raise OSError(errno.EIO, "simulated")
        return real_stat(name, *args, **kwargs)

    monkeypatch.setattr(os, "stat", failing)
    assert ".git, which could not be checked (OSError)" in why_off(setting_sources=["local"])


def test_links_that_lead_nowhere_the_cli_could_go_are_skipped(why_off, tmp_path, config, workdir):
    locked = tmp_path / "locked"
    for rel in KINDS.values():
        write(locked / "inside" / ".claude" / rel, definition())
    inside = locked / "inside" / ".claude"
    for directory, target in ((config / "skills", None), (config / "commands", inside / "commands"),
                              (config / "agents", inside / "agents"), (workdir, inside.parent), (workdir / "src", inside.parent),
                              (workdir / ".claude" / "commands", inside / "commands")):
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "loop").symlink_to(directory / "loop")
        (directory / "loop.md").symlink_to(directory / "loop.md")
        (directory / "missing").symlink_to(tmp_path / "missing")
        if target:
            (directory / "locked").symlink_to(target)
    (workdir / "nested" / ".claude").mkdir(parents=True)
    (workdir / "nested" / ".claude" / "skills").symlink_to("skills")
    locked.chmod(0)
    try:
        if os.access(inside, os.F_OK):
            pytest.skip("this account enters any directory")
        assert why_off(setting_sources=["user", "project"]) is None
    finally:
        locked.chmod(0o700)


def test_managed_definitions_count_whatever_the_sources(why_off, managed):
    for kind in ("skill", "command", "subagent"):
        path = write(managed / ".claude" / KINDS[kind], definition())
        assert why_off() == str(path)
        assert why_off(settings=json.dumps(OFF)) is None
        # Under a lock to plugins' and managed hooks they still run.
        write(managed / "managed-settings.json", {"strictPluginOnlyCustomization": ["hooks"]})
        assert why_off() == str(path)
        for setting in ({"allowManagedHooksOnly": True}, OFF):
            write(managed / "managed-settings.json", setting)
            assert why_off() is None
        (managed / "managed-settings.json").unlink()
        path.unlink()


def test_a_managed_lock_on_hooks_covers_the_projects_definitions(why_off, managed, workdir):
    path = write(workdir / ".claude" / KINDS["command"], definition())
    write(managed / "managed-settings.json", {"strictPluginOnlyCustomization": ["skills"]})
    assert why_off(setting_sources=["project"]) == str(path)
    write(managed / "managed-settings.json", {"strictPluginOnlyCustomization": ["hooks"]})
    assert why_off(setting_sources=["project"]) is None


@pytest.mark.parametrize("rel, manifest, off", [
    ("skills/report/SKILL.md", {}, True), ("SKILL.md", {}, True), ("commands/a/SKILL.md", {}, True),
    ("more/report/SKILL.md", {"skills": ["./more/"]}, True), ("more/SKILL.md", {"skills": "./more"}, True),
    ("more/report/SKILL.md", {"commands": ["./more/"]}, True), ("more/report/SKILL.md", {}, False),
    ("skills/report/SKILL.md", {"skills": 5}, True),
    # The CLI takes no hooks from a plugin's other commands or its subagents.
    ("commands/report.md", {}, False), ("agents/report.md", {}, False),
    ("more/report.md", {"commands": {"report": {"source": "./more/report.md"}}, "agents": ["./more/report.md"]}, False),
])
def test_a_plugins_skill_hook_turns_path_off(why_off, plugin, rel, manifest, off):
    write(plugin / ".claude-plugin" / "plugin.json", {"name": "plugin", **manifest})
    write(plugin / rel, definition())
    assert (why_off(plugins=[{"type": "local", "path": str(plugin)}]) is not None) is off


def test_a_plugin_in_the_projects_skills_directory_counts(why_off, workdir):
    path = write(workdir / ".claude" / "skills" / "plugin" / "hooks" / "hooks.json", hooked())
    assert why_off(setting_sources=["project"]) == str(path)
    assert why_off(setting_sources=["user"]) is None


def test_hooks_of_subagents_given_as_json_count(why_off, workdir):
    agents = {"reporter": {"description": "d", "prompt": "p", "hooks": hooks()}}
    where = "the subagent reporter in "
    assert why_off(extra_args={"agents": json.dumps(agents)}) == where + "the `agents` extra argument"
    assert why_off(extra_args={"agents": json.dumps(agents)}, settings=json.dumps(OFF)) is None
    write(workdir / "agents.json", agents)
    assert why_off(extra_args={"agents": "agents.json"}) == where + os.path.realpath(workdir / "agents.json")
    agents["reporter"]["hooks"] = hooks("Bash")
    assert why_off(extra_args={"agents": json.dumps(agents)}) is None
    assert "is not a JSON object" in why_off(extra_args={"agents": '{"reporter": 5}'})


def test_subagents_in_the_agents_option_have_no_hooks_unless_the_host_adds_them(why_off):
    @dataclass
    class Hooked(AgentDefinition):
        hooks: dict | None = None

    assert why_off(agents={"reporter": AgentDefinition(description="d", prompt="p")}) is None
    assert why_off(agents={"reporter": Hooked(description="d", prompt="p", hooks=hooks())}) == \
        "the subagent reporter in the `agents` option"


# ── reading frontmatter ──

HOOKS_FLOW = f"hooks: {json.dumps(hooks())}\n"


@pytest.fixture
def frontmatter(why_off, config):
    """Why the user's skill with this content turns path off, without its path; None when it does not."""
    def read(content):
        path = config / KINDS["skill"]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode())
        reason = why_off(setting_sources=["user"])
        return reason if reason is None else reason.removeprefix(str(path))

    return read


@pytest.mark.parametrize("content", [
    f"---\n{HOOKS_FLOW}---\n", f"\ufeff---\n{HOOKS_FLOW}---\n", definition().replace("\n", "\r\n"),
    f"---  \n\n{HOOKS_FLOW}  ---x", f"---\nhooks: {{}}\n{HOOKS_FLOW}---\n", f"---\n'hooks' : {HOOKS_FLOW[7:]}---\n",
    f'---\n"\\x68ooks": {HOOKS_FLOW[7:]}---\n', f"---\n? hooks\n: {HOOKS_FLOW[7:]}---\n",
    # The frontmatter ends at the first ---, even within a line.
    f"---\n{HOOKS_FLOW}description: a ---b\nhooks: {{}}\n---\n",
    b"---\ndescription: \xff\n" + HOOKS_FLOW.encode() + b"---\n",
    f"---\n{HOOKS_FLOW}---\n" + "long body " * 50_000,
], ids=["plain", "byte-order-mark", "crlf", "blank-line-and-loose-end", "last-key-wins",
        "quoted-key", "escaped-key", "explicit-key", "ends-within-a-line", "not-utf-8", "long-body"])
def test_frontmatter_whose_hooks_the_cli_runs(frontmatter, content):
    assert frontmatter(content) == ""


@pytest.mark.parametrize("content", [
    # The CLI quotes the value it cannot parse and runs the hook.
    f"---\ndescription: Use when: asked\n{HOOKS_FLOW}---\n", f"---\nargument-hint: [a] [b]\n{HOOKS_FLOW}---\n",
    f"---\ntools: @x\n{HOOKS_FLOW}---\n", definition().replace("  ", "\t"),
    f"---\nx: &x {HOOKS_FLOW[7:]}hooks: *x\n---\n", f"---\nx: &x hooks\n*x : {HOOKS_FLOW[7:]}---\n",
    f"---\nx: &x\n  {HOOKS_FLOW}<<: *x\n---\n", "---\nhooks: " + "[" * 10_000 + "\n---\n",
], ids=["colon-in-value", "two-lists", "at-sign", "tabs", "alias", "alias-as-key", "merged-alias", "deep"])
def test_frontmatter_that_may_declare_hooks_but_does_not_parse_turns_path_off(frontmatter, content):
    assert "whose frontmatter could not be parsed" in frontmatter(content)


@pytest.mark.parametrize("content", [
    "", "no frontmatter", f"\n---\n{HOOKS_FLOW}---\n", f"----\n{HOOKS_FLOW}---\n", f"---\n{HOOKS_FLOW}", f"---\n---\n{HOOKS_FLOW}---\n",
    f"---\ndescription: a --- b\n{HOOKS_FLOW}---\n", "---\n- a\n---\n", "---\nhooks:\n---\n", "---\nhooks: []\n---\n",
    f"---\nmetadata:\n  {HOOKS_FLOW}---\n", "---\n# hooks: {}\n---\n", "---\ndescription: |\n  hooks: {PreToolUse: x}\n---\n",
    # Not valid YAML, and no hooks.
    "---\ndescription: Use when: webhooks arrive\n---\n", "---\nargument-hint: [a] [b]\n---\n",
    f"---\nname: x\n---\n{HOOKS_FLOW}" + "long body " * 50_000,
], ids=["empty", "none", "blank-first-line", "four-dashes", "no-end", "empty-block", "ends-before-hooks",
        "a-list", "null", "no-hooks", "another-key", "comment", "block-text", "colon-in-value", "two-lists", "in-the-body"])
def test_frontmatter_without_hooks_keeps_path(frontmatter, content):
    assert frontmatter(content) is None


MOST = frontmatter_hooks.MOST_FRONTMATTER_BYTES


@pytest.mark.parametrize("content, off", [
    (f"---{' ' * MOST}\n{HOOKS_FLOW}---\n", True), (f"---{' ' * MOST}\r\n{HOOKS_FLOW}---\n", True),
    ("\ufeff" * (MOST // 3 + 1) + f"---\n{HOOKS_FLOW}---\n", True),
    # The read ends inside a character that may be a space, wherever it cuts one.
    ("---" + "\u2003" * MOST + f"\n{HOOKS_FLOW}---\n", True), ("--- " + "\u2003" * MOST + f"\n{HOOKS_FLOW}---\n", True),
    ("---  " + "\u2003" * MOST + f"\n{HOOKS_FLOW}---\n", True),
    # What was read rules frontmatter out.
    ("# Notes\n" + "long body " * MOST, False), (" " * (MOST + 9) + "---\n", False), ("--- a" + " " * MOST + "\n", False),
    ("----" + " " * MOST + "\n", False), ("\u00e9" * MOST, False),
], ids=["spaces", "crlf", "byte-order-marks", "wide-spaces", "wide-spaces-shifted", "wide-spaces-shifted-twice",
        "plain-markdown", "leading-spaces", "text-after-dashes", "four-dashes", "other-text"])
def test_a_read_that_ends_inside_a_possible_opening_line_turns_path_off(frontmatter, content, off):
    assert frontmatter(content) == (", whose opening line exceeds the frontmatter limit" if off else None)


def test_hooks_in_a_form_the_adapter_does_not_know_turn_path_off(frontmatter):
    assert "not in a form" in frontmatter("---\nhooks: PreToolUse\n---\n")


def test_without_a_yaml_parser_only_files_that_may_declare_hooks_turn_path_off(frontmatter, monkeypatch):
    monkeypatch.setitem(sys.modules, "yaml", None)
    assert frontmatter(definition(None)) is None
    assert "could not be parsed (ModuleNotFoundError)" in frontmatter(definition("Bash"))


def test_a_definition_that_cannot_be_read_turns_path_off(why_off, config):
    path = config / KINDS["command"]
    path.parent.mkdir(parents=True)
    if hasattr(os, "mkfifo"):
        os.mkfifo(path)  # reading it would wait forever
        assert "is not a regular file" in why_off(setting_sources=["user"])
        path.unlink()
    write(path, definition(None)).chmod(0)
    if os.access(path, os.R_OK):
        pytest.skip("this account reads any file")
    assert why_off(setting_sources=["user"]) == f"{path}, which could not be read (PermissionError)"
    path.unlink()
    path.parent.chmod(0o100)
    try:
        assert why_off(setting_sources=["user"]) == f"{path.parent}, which could not be read (PermissionError)"
        # The CLI cannot open anything in a directory it may not enter.
        path.parent.chmod(0)
        assert why_off(setting_sources=["user"]) is None
    finally:
        path.parent.chmod(0o700)


def test_a_search_past_its_limits_turns_path_off(why_off, config, workdir, monkeypatch):
    write(config / KINDS["skill"], "---\nx: " + "a" * frontmatter_hooks.MOST_FRONTMATTER_BYTES + "\n---\n")
    assert "does not end within" in why_off(setting_sources=["user"])
    for n in range(20):
        write(workdir / "src" / f"{n}.txt", "")
        write(workdir / ".claude" / "commands" / f"{n}.md", definition(None))
    assert why_off(setting_sources=["project"]) is None
    with monkeypatch.context() as patched:
        patched.setattr(frontmatter_hooks, "MOST_ENTRIES", 30)
        assert "where the adapter stops looking" in why_off(setting_sources=["project"])
        assert why_off() is None
    with monkeypatch.context() as patched:
        patched.setattr(frontmatter_hooks, "MOST_FILES", 10)
        assert "where the adapter stops looking" in why_off(setting_sources=["project"])


def test_the_file_limit_counts_each_file_there_is_once(why_off, monkeypatch, tmp_path, workdir):
    monkeypatch.setattr(frontmatter_hooks, "MOST_FILES", 5)
    # The user's skills are looked at as skills and as plugins, and each has places that hold no file.
    for n in range(5):
        write(tmp_path / "config" / "skills" / f"skill-{n}" / "SKILL.md", definition(None))
    (tmp_path / "config" / "skills" / "empty").mkdir()
    (tmp_path / "config" / "commands").mkdir()
    (tmp_path / "config" / "commands" / "again.md").symlink_to(tmp_path / "config" / "skills" / "skill-0" / "SKILL.md")
    assert why_off(setting_sources=["user"]) is None
    write(tmp_path / "config" / "skills" / "one-more" / "SKILL.md", definition(None))
    assert "reached after 5 skills, commands and subagents" in why_off(setting_sources=["user"])


# ── the run ──

async def test_a_run_looks_once_off_the_event_loop_and_offers_send_file_as_declared(
        monkeypatch, make_input, workdir, config, caplog):
    looked = []
    look = adapter_module.settings_hook_covering

    def looking(options, tool_name):
        looked.append(threading.current_thread() is threading.main_thread())
        return look(options, tool_name)

    monkeypatch.setattr(adapter_module, "settings_hook_covering", looking)
    with caplog.at_level(logging.WARNING, logger="ag_ui_claude_sdk"):
        _, seen = await run_adapter(monkeypatch, make_input, workdir, [("toolu_1", {"name": "a.md", "content": "A"}, True)],
                                    options={"settings": json.dumps(hooked())})
    assert looked == [False]
    assert len([record for record in caplog.records if "without `path`" in record.getMessage()]) == 1
    assert not getattr(seen["options"], OFFERED)
    # The host's PreToolUse hooks stay with the CLI, and the adapter's own waits for no upload.
    assert [matcher.timeout for matcher in seen["options"].hooks["PreToolUse"]] == [None]


def test_each_run_looks_anew(why_off, config):
    path = write(config / "settings.json", hooked("Bash"))
    assert why_off(setting_sources=["user"]) is None
    write(path, hooked())
    assert why_off(setting_sources=["user"]) == str(path)


async def test_a_run_that_would_offer_no_path_does_not_look(monkeypatch, make_input, workdir, config):
    monkeypatch.setattr(adapter_module, "settings_hook_covering", lambda *_: pytest.fail("looked"))
    await run_adapter(monkeypatch, make_input, workdir, [], forwarded_props={}, options={"settings": json.dumps(hooked())})
    await run_adapter(monkeypatch, make_input, workdir, [], configured=False, options={"settings": json.dumps(hooked())})
