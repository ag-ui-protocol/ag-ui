"""Internal helpers shared by both translator directions.

These are deliberately tiny, side-effect-free, and dependency-light so they
can be reused by either translator without coupling them.
"""

import json
import logging
import uuid
from typing import Any

from pydantic import BaseModel

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# ID generation
# ---------------------------------------------------------------------------

def new_message_id() -> str:
    """Generate a fresh AG-UI message id (msg_<hex>)."""
    return f"msg_{uuid.uuid4().hex}"


def new_reasoning_id() -> str:
    """Generate a fresh reasoning id (rs_<hex>, matching the wire prefix)."""
    return f"rs_{uuid.uuid4().hex}"


def new_tool_call_id() -> str:
    """Generate a fresh tool call id (call_<hex>)."""
    return f"call_{uuid.uuid4().hex}"


def new_tool_result_id(call_id: str) -> str:
    """Derive the tool result message id (<call_id>-result).

    Deterministic — the wire has no id on function_call_output, so the
    result id is derived from the call_id it answers. Hyphen never
    appears in wire ids, marking the suffix as ours.

    Args:
        call_id: The tool call id being answered.

    Returns:
        The derived result message id.
    """
    return f"{call_id}-result"


# ---------------------------------------------------------------------------
# Polymorphic attribute / value reading
# ---------------------------------------------------------------------------

def read_attr(obj: Any, name: str) -> Any:
    """Read a field from a pydantic model or a dict — whichever we got.

    The SDK and AG-UI both hand us a mix of dicts and pydantic objects
    depending on whether something has been through JSON serialization
    yet. This shields callers from caring.

    Args:
        obj: A pydantic model, a dict, or None.
        name: The field/key name to read.

    Returns:
        The field value, or None if obj is None or the field is missing.
    """
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(name)
    return getattr(obj, name, None)


def _json_default(value: Any) -> Any:
    """json.dumps fallback: a pydantic model as its own JSON, else str(value)."""
    if isinstance(value, BaseModel):
        try:
            # Pydantic's JSON mode applies the model's serializers and handles
            # keys json.dumps rejects. Decoded so the outer dump can embed it.
            return json.loads(value.model_dump_json())
        except Exception as exc:  # noqa: BLE001 — a custom serializer can raise
            # Not str(value): a model's repr can show excluded or masked fields.
            logger.debug("Could not serialize a tool output model: %s", type(exc).__name__)
            return "<unserializable model>"
    try:
        model_dump = getattr(value, "model_dump", None)
        if callable(model_dump):
            return model_dump()
    except Exception as exc:  # noqa: BLE001 — never let stringification raise
        logger.debug("model_dump() failed during stringification: %s", type(exc).__name__)
    return str(value)


def _with_json_keys(value: Any) -> Any:
    """Copy nested containers, turning dict keys json.dumps rejects into strings."""
    if isinstance(value, dict):
        return {
            k if k is None or isinstance(k, (str, int, float)) else str(k): _with_json_keys(v)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_with_json_keys(v) for v in value]
    return value


def to_string(value: Any) -> str:
    """Best-effort stringification for tool outputs and content payloads.

    Args:
        value: Any value — string, None, or JSON-serializable object.

    Returns:
        A string representation, empty string for None.
    """
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, default=_json_default)
    except TypeError:
        # default= is not called for dict keys, so a date key lands here.
        try:
            return json.dumps(_with_json_keys(value), default=_json_default)
        except (TypeError, ValueError, RecursionError):
            return str(value)
    except ValueError:
        return str(value)


__all__ = [
    "new_message_id",
    "new_reasoning_id",
    "new_tool_call_id",
    "new_tool_result_id",
    "read_attr",
    "to_string",
]
