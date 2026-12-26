"""
AG-UI integration for Anthropic Claude Agent SDK.

The adapter manages the SDK client lifecycle internally — just call
``adapter.run(input_data)`` and iterate over the resulting AG-UI events.

Example:
    from ag_ui_claude_sdk import ClaudeAgentAdapter, add_claude_fastapi_endpoint
    
    adapter = ClaudeAgentAdapter(name="my_agent", options={"model": "claude-haiku-4-5"})
    add_claude_fastapi_endpoint(app=app, adapter=adapter, path="/my_agent")

For full documentation on ClaudeAgentOptions, see:
https://platform.claude.com/docs/en/agent-sdk/python
"""

from importlib.metadata import version, PackageNotFoundError

from .adapter import ClaudeAgentAdapter
from .endpoint import add_claude_fastapi_endpoint
from .config import (
    ALLOWED_FORWARDED_PROPS,
    HOST_METADATA_FORWARDED_PROP_PREFIX,
    STATE_MANAGEMENT_TOOL_NAME,
    AG_UI_MCP_SERVER_NAME,
)
from .handlers import SUBAGENT_TASK_ACTIVITY_TYPE
from .heartbeat import (
    HEARTBEAT_EVENT_NAME,
    HEARTBEAT_ENV_VAR,
    DEFAULT_HEARTBEAT_SECONDS,
    MIN_HEARTBEAT_SECONDS,
    MAX_HEARTBEAT_SECONDS,
)

try:
    __version__ = version("ag-ui-claude-sdk")
except PackageNotFoundError:
    __version__ = "0.0.0+unknown"
__all__ = [
    "ClaudeAgentAdapter",
    "SessionBinding",
    "SessionBindingStore",
    "add_claude_fastapi_endpoint",
    # Configuration constants
    "ALLOWED_FORWARDED_PROPS",
    "HOST_METADATA_FORWARDED_PROP_PREFIX",
    "STATE_MANAGEMENT_TOOL_NAME",
    "AG_UI_MCP_SERVER_NAME",
    # activity_type a frontend registers a subagent renderer against
    "SUBAGENT_TASK_ACTIVITY_TYPE",
    # keepalive CUSTOM event sent while a run is quiet (heartbeat_interval)
    "HEARTBEAT_EVENT_NAME",
    "HEARTBEAT_ENV_VAR",
    "DEFAULT_HEARTBEAT_SECONDS",
    "MIN_HEARTBEAT_SECONDS",
    "MAX_HEARTBEAT_SECONDS",
]


from .recovery import SessionBinding, SessionBindingStore, ABANDONED_CHILD_TOOL_RESULT
__all__.append("ABANDONED_CHILD_TOOL_RESULT")

from .native_recovery import NativeChildRecoveryConfig
__all__.append("NativeChildRecoveryConfig")
