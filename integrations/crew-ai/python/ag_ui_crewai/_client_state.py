"""Which Flow state fields a request may write.

``RunAgentInput.state`` is shared with the client by design, so every field is
client-writable unless the endpoint names the shared ones in
``client_state_keys``. ``forwardedProps`` are per-request hints rather than
state, so they reach a Flow state field only when that list names it.

Applied by the endpoints BEFORE ``crewai_prepare_inputs``, whose signature and
merge are a public surface that integrations wrap.
"""

import logging
from collections.abc import Iterable
from typing import Any

from ._checkpoint import _RESUME_KEYS
from .utils import camel_to_snake

_LOGGER = logging.getLogger(__name__)

# Set by the adapter itself on every run, so a client copy never reaches the Flow
# and leaving it out is not worth reporting: clients echo the whole snapshot back.
_ADAPTER_STATE_KEYS = frozenset(
    {"id", "messages", "tools", "context", "copilotkit", "ag-ui"}
)

# Read by the adapter from ``forwardedProps`` directly. The A2UI flag still has to
# reach ``crewai_prepare_inputs``; the checkpoint keys are read off the request.
_A2UI_FLAG = "injectA2UITool"
_ADAPTER_PROPS = frozenset({_A2UI_FLAG, "crewai", *_RESUME_KEYS})

# Names come from the client, so one log line is bounded in both directions.
_MAX_LOGGED_NAMES = 20
_MAX_LOGGED_NAME_LENGTH = 100


def _loggable(names: list[str]) -> list[str]:
    return [name[:_MAX_LOGGED_NAME_LENGTH] for name in sorted(names)[:_MAX_LOGGED_NAMES]]


def resolve_client_state_keys(keys: Iterable[str] | None) -> frozenset[str] | None:
    """Validate ``client_state_keys``; ``None`` means the option is not set."""
    if keys is None:
        return None
    # A bare string is iterable, and would be read as one field per character.
    if isinstance(keys, (str, bytes)) or not isinstance(keys, Iterable):
        raise ValueError(
            f"client_state_keys must be a list of field names, got "
            f"{type(keys).__name__}"
        )
    resolved = frozenset(keys)
    if not all(isinstance(key, str) for key in resolved):
        raise ValueError("client_state_keys must contain only strings")
    return resolved


class ClientStateFilter:
    """One endpoint's ``client_state_keys``, applied to each request."""

    def __init__(self, keys: Iterable[str] | None, *, path: str):
        self._keys = resolve_client_state_keys(keys)
        self._path = path
        self._warned = False

    def apply(self, state: Any, forwarded_props: Any) -> tuple[Any, Any]:
        """Return ``state`` and ``forwarded_props`` without the fields not allowed.

        Non-mapping values pass through: ``crewai_prepare_inputs`` ignores them.
        """
        dropped_state: list[str] = []
        dropped_props: list[str] = []

        if self._keys is not None and isinstance(state, dict):
            dropped_state = [
                key
                for key in state
                if key not in self._keys and key not in _ADAPTER_STATE_KEYS
            ]
            state = {key: value for key, value in state.items() if key in self._keys}

        if isinstance(forwarded_props, dict):
            # Compared in the form ``crewai_prepare_inputs`` writes, so a camelCase
            # spelling cannot land on a snake_case field that is not listed.
            allowed = [
                key
                for key in forwarded_props
                if key == _A2UI_FLAG or camel_to_snake(key) in (self._keys or ())
            ]
            dropped_props = [
                key
                for key in forwarded_props
                if key not in allowed and key not in _ADAPTER_PROPS
            ]
            # Exact field names go last: when a request sends two spellings of one
            # field, the merge keeps the last one.
            allowed.sort(key=lambda key: key == camel_to_snake(key))
            forwarded_props = {key: forwarded_props[key] for key in allowed}

        if dropped_state or dropped_props:
            self._log(dropped_state, dropped_props)
        return state, forwarded_props

    def _log(self, dropped_state: list[str], dropped_props: list[str]) -> None:
        # Unlisted ``state`` fields arrive on every turn, because clients echo the
        # snapshot back. A dropped forwarded prop is more likely a setting the app
        # still expects, so the first one per endpoint is a WARNING.
        level = logging.DEBUG
        if dropped_props and not self._warned:
            self._warned = True
            level = logging.WARNING
        _LOGGER.log(
            level,
            "ag-ui-crewai endpoint %s did not apply client fields that "
            "client_state_keys does not list: state=%r forwardedProps=%r",
            self._path,
            _loggable(dropped_state),
            _loggable(dropped_props),
        )
