"""
The lists of RunAgentInput stop validating at their first invalid item, at
every depth, and accept the same valid input as a plain list.
"""

import unittest

from pydantic import ValidationError

from ag_ui.core import RunAgentInput

MANY = 1000

BASE = {"threadId": "t", "runId": "r", "messages": []}

USER = {"id": "1", "role": "user", "content": "hi"}

ASSISTANT = {"id": "2", "role": "assistant"}

TOOL = {"id": "3", "role": "tool", "toolCallId": "c1"}


def errors_of(document):
    with unittest.TestCase().assertRaises(ValidationError) as caught:
        RunAgentInput.model_validate(document)
    return caught.exception.errors()


class RunInputListsStopAtTheFirstInvalidItem(unittest.TestCase):
    def test_top_level_lists_report_one_error(self):
        for field in ("messages", "tools", "context", "resume"):
            with self.subTest(field):
                errors = errors_of({**BASE, field: [0] * MANY})
                self.assertEqual([error["loc"] for error in errors], [(field, 0)])

    def test_tool_calls_report_one_error(self):
        message = {**ASSISTANT, "toolCalls": [0] * MANY}
        errors = errors_of({**BASE, "messages": [message]})
        self.assertEqual(
            [error["loc"] for error in errors],
            [("messages", 0, "assistant", "toolCalls", 0)],
        )

    def test_content_parts_report_one_error_per_union_branch(self):
        # content is a string or a list of parts, and a value that fits
        # neither is reported once for each.
        for message in (USER, TOOL):
            role = message["role"]
            with self.subTest(role):
                errors = errors_of(
                    {**BASE, "messages": [{**message, "content": [0] * MANY}]}
                )
                self.assertEqual(len(errors), 2)
                self.assertEqual(errors[0]["loc"], ("messages", 0, role, "content", "str"))
                self.assertEqual(errors[1]["loc"][:4], ("messages", 0, role, "content"))
                self.assertEqual(errors[1]["loc"][-1], 0)

    def test_the_first_invalid_item_is_the_one_reported(self):
        errors = errors_of({**BASE, "messages": [USER, USER, 0, 0]})
        self.assertEqual([error["loc"] for error in errors], [("messages", 2)])

    def test_each_list_reports_its_own_first_error(self):
        errors = errors_of({**BASE, "messages": [0, 0], "tools": [0, 0]})
        self.assertEqual(
            [error["loc"] for error in errors], [("messages", 0), ("tools", 0)]
        )

    def test_valid_lists_round_trip_unchanged(self):
        document = {
            **BASE,
            "messages": [
                USER,
                {**USER, "content": [{"type": "text", "text": "a"}] * 2},
                {
                    **ASSISTANT,
                    "toolCalls": [
                        {
                            "id": "c1",
                            "type": "function",
                            "function": {"name": "f", "arguments": "{}"},
                        }
                    ],
                },
                {**TOOL, "content": [{"type": "text", "text": "b"}]},
            ],
            "tools": [{"name": "f", "description": "d"}] * 2,
            "context": [{"description": "d", "value": "v"}] * 2,
            "resume": [{"interruptId": "i", "status": "resolved"}] * 2,
        }
        parsed = RunAgentInput.model_validate(document)
        self.assertEqual(parsed.model_dump(by_alias=True), document)


if __name__ == "__main__":
    unittest.main()
