"""Frontend handlers may return any JSON value, not only objects."""

import json

import pytest
from ag_ui.core import TextInputContent, ToolMessage
from ag_ui_adk import ADKAgent


@pytest.mark.parametrize(
    "value",
    [[{"id": "INC-1041"}], [], "approved", 42, False, None, {"records": []}],
)
def test_function_response_accepts_json_values(value):
    message = ToolMessage(
        id="result", role="tool", tool_call_id="client-call", content=json.dumps(value)
    )
    parts = ADKAgent._build_function_response_parts(
        None,
        [{"message": message, "tool_name": "get_records"}],
        {"client-call": "adk-call"},
    )
    response = parts[0].function_response
    assert response.response == (value if isinstance(value, dict) else {"result": value})
    assert response.name == "get_records"
    assert response.id == "adk-call"


@pytest.mark.parametrize(
    "content, expected",
    [
        ("", {"error": "Permission denied"}),
        ("   ", {"error": "Permission denied"}),
        ("Try again", {"result": "Try again", "error": "Permission denied"}),
        ('{"code": 403}', {"code": 403, "error": "Permission denied"}),
        ("[1, 2]", {"result": [1, 2], "error": "Permission denied"}),
        (
            [TextInputContent(type="text", text="Try again")],
            {"result": "Try again", "error": "Permission denied"},
        ),
    ],
)
def test_function_response_carries_tool_message_error(content, expected):
    """A failed tool reaches the model as a failure, not as a success (#3800)."""
    message = ToolMessage(
        id="result",
        role="tool",
        tool_call_id="call",
        content=content,
        error="Permission denied",
    )
    parts = ADKAgent._build_function_response_parts(
        None, [{"message": message, "tool_name": "change_theme"}], {}
    )
    assert parts[0].function_response.response == expected
