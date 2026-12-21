"""
Configuration constants for Claude Agent SDK adapter.

Defines whitelists, defaults, and configuration options.
"""

from numbers import Real
from typing import Any, Optional

# Largest ``query_timeout_seconds``: the TypeScript adapter's ``queryTimeoutMs``
# maximum (the largest delay ``setTimeout`` honours), so both accept the same caps.
MAX_QUERY_TIMEOUT_SECONDS = 2_147_483.647


def resolve_query_timeout(value: Any) -> Optional[float]:
    """Validate ``query_timeout_seconds``: ``None`` or ``0`` mean no cap.

    Anything else must be a real number of seconds (not a bool), finite, not
    negative and at most :data:`MAX_QUERY_TIMEOUT_SECONDS`; otherwise
    ``ValueError``. A valid cap is returned unchanged.
    """
    if value is None:
        return None
    # Comparisons reject NaN and infinities too, and work for any Real.
    if isinstance(value, bool) or not isinstance(value, Real) or not (0 <= value <= MAX_QUERY_TIMEOUT_SECONDS):
        raise ValueError(
            "query_timeout_seconds must be None, 0 (no cap) or a number of seconds "
            f"up to {MAX_QUERY_TIMEOUT_SECONDS:.3f}; got {value!r}"
        )
    return value or None

# Whitelist of forwarded_props keys that can be applied as per-run option overrides
# These are runtime execution controls, not agent identity/security settings
ALLOWED_FORWARDED_PROPS = {
    # Session control
    "resume",                    # Session ID to resume
    "fork_session",             # Fork vs continue session
    "resume_session_at",        # Time travel to specific message
    
    # Model control  
    "model",                    # Per-run model override
    "fallback_model",           # Fallback if primary fails
    "temperature",              # Sampling temperature
    "max_tokens",               # Response length limit
    "max_thinking_tokens",      # Reasoning depth limit
    "max_turns",                # Conversation turn limit
    "max_budget_usd",          # Cost limit per run
    
    # Output control
    "output_format",            # Structured output schema
    "include_partial_messages", # Streaming granularity
    
    # Optional features
    "enable_file_checkpointing", # File change tracking
    "strict_mcp_config",         # MCP validation strictness
    "betas",                     # Beta feature flags
}

# forwarded_props keys with this prefix are host metadata (OpenBot sends
# openbotRun, openbotBotId, openbotThreadId, ... on every run). They are never
# applied to Claude options and are dropped without a warning.
HOST_METADATA_FORWARDED_PROP_PREFIX = "openbot"

# Special tool name for state management
STATE_MANAGEMENT_TOOL_NAME = "ag_ui_update_state"
# Full prefixed name as it appears from Claude SDK
STATE_MANAGEMENT_TOOL_FULL_NAME = "mcp__ag_ui__ag_ui_update_state"

# MCP server name for dynamic AG-UI tools
AG_UI_MCP_SERVER_NAME = "ag_ui"
