"""Shared defaults for the example agents."""

import os
from typing import Any

from ag_ui_copilot_sdk import CopilotAgent


def define_agent(
    client: Any, *, session_options: dict[str, Any] | None = None, **kwargs: Any
) -> CopilotAgent:
    return CopilotAgent(
        client,
        model=os.getenv("COPILOT_MODEL"),
        skip_frontend_permission=True,
        session_options={
            "enable_config_discovery": False,
            "hooks": {"enable_host_hooks": False},
            **(session_options or {}),
        },
        **kwargs,
    )
