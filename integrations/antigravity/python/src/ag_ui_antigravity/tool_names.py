"""Tool names shared by registration, approval and step translation."""

from __future__ import annotations

from typing import Iterable

from ag_ui.core import Tool as AGUITool
from google.antigravity import types as ag_types

# The local harness advertises different names to the model than it sends to
# hooks and steps. Reserve both even if a capability is currently disabled.
# Include the 0.1.x harness's internal names and function declarations,
# even those exposed only with subagents, MCP or skills enabled.
BUILTIN_TOOL_NAMES = frozenset(tool.value for tool in ag_types.BuiltinTools) | {
    "list_dir",
    "grep_search",
    "find_by_name",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "start_subagent",
    "invoke_subagent",
    "define_subagent",
    "manage_subagents",
    "send_message",
    "manage_task",
    "schedule",
    "run_workflow",
    "skill_lookup",
    "list_skills",
    "lookup_skill",
    "lookup_skills",
    "get_skill_resources",
    "call_mcp_tool",
    "list_resources",
    "read_resource",
    "send_command_input",
    "command_status",
    "read_terminal",
    "view_code_item",
    "view_content_chunk",
    "codebase_search",
    "browser_subagent",
    "notify_user",
    "task_boundary",
}


class InvalidFrontendTool(ValueError):
    """A client tool conflicts with a tool that runs on the server."""


def validate_frontend_tools(
    tools: Iterable[AGUITool], server_names: Iterable[str]
) -> None:
    taken = BUILTIN_TOOL_NAMES.union(name.strip().lower() for name in server_names)
    for tool in tools:
        if tool.name.strip().lower() in taken:
            raise InvalidFrontendTool(
                f"Frontend tool name {tool.name!r} is reserved by the server. "
                "Choose a different name."
            )


def is_custom_call(call: ag_types.ToolCall) -> bool:
    """Only unscoped custom tools can be dispatched by the UI bridge."""
    return (
        call.server_name is None
        and call.name.strip().lower() not in BUILTIN_TOOL_NAMES
    )
