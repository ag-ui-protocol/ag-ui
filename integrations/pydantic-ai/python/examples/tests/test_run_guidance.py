"""Exercise the stock chat endpoint with a local, recording model."""

import asyncio
import json
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import count
from threading import Barrier, Thread
from unittest.mock import patch

from ag_ui.core import RunAgentInput
from pydantic_ai import Agent, DeferredToolRequests, capture_run_messages
from pydantic_ai.messages import ModelRequest, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.models.openai import OpenAIResponsesModel
from pydantic_ai.providers.openai import OpenAIProvider
from starlette.testclient import TestClient

# The example initializes its OpenAI agents on import. Tests override the
# stock model with either a FunctionModel or a loopback Responses server.
with patch.dict(os.environ, {'OPENAI_API_KEY': 'sk-test'}):
    from server import agentic_chat, app

ROLE = 'OpenBot standing role'
TOOLS = 'OpenBot granted tools guidance'
PATH = '/agentic_chat'
USER = {'id': 'user', 'role': 'user', 'content': 'Please continue.'}
STOCK_TOOL = 'current_time'


def guidance(role='role-alpha', tools='guidance-alpha'):
    return [
        {'description': ROLE, 'value': role},
        {'description': TOOLS, 'value': tools},
    ]


def tool_call(name, call_id):
    return {
        'id': f'assistant-{call_id}',
        'role': 'assistant',
        'toolCalls': [
            {
                'id': call_id,
                'type': 'function',
                'function': {'name': name, 'arguments': '{}'},
            }
        ],
    }


@contextmanager
def capture_openai_requests():
    requests = []

    class ResponsesHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != '/v1/responses':
                self.send_error(404)
                return
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append(request)
            text = {'type': 'output_text', 'text': 'Done.', 'annotations': []}
            item = {
                'type': 'message',
                'id': 'msg_test',
                'role': 'assistant',
                'status': 'completed',
                'content': [text],
            }
            response = {
                'id': 'resp_test',
                'created_at': 1780000000,
                'model': request['model'],
                'object': 'response',
                'output': [],
                'parallel_tool_calls': True,
                'tool_choice': 'auto',
                'tools': [],
                'status': 'in_progress',
            }
            events = [
                ('response.created', {'response': response}),
                (
                    'response.output_item.added',
                    {
                        'item': dict(item, content=[], status='in_progress'),
                        'output_index': 0,
                    },
                ),
                (
                    'response.output_text.delta',
                    {
                        'item_id': item['id'],
                        'output_index': 0,
                        'content_index': 0,
                        'delta': text['text'],
                        'logprobs': [],
                    },
                ),
                ('response.output_item.done', {'item': item, 'output_index': 0}),
                (
                    'response.completed',
                    {
                        'response': dict(response, status='completed', output=[item]),
                    },
                ),
            ]
            stream = ''.join(
                f'event: {kind}\ndata: {json.dumps(dict(data, type=kind, sequence_number=index))}\n\n'
                for index, (kind, data) in enumerate(events)
            ).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Content-Length', str(len(stream)))
            self.end_headers()
            self.wfile.write(stream)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(('127.0.0.1', 0), ResponsesHandler) as server:
        thread = Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01})
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}/v1', requests
        finally:
            server.shutdown()
            thread.join()


class RunGuidanceTest(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for name in (
            'AG_UI_GUIDANCE_TOKEN',
            'AG_UI_TRUSTED_INGRESS',
            'AG_UI_RUN_GUIDANCE',
        ):
            os.environ.pop(name, None)
        self.wire = []
        self.model = FunctionModel(stream_function=self.record)
        self.client = TestClient(app, client=('127.0.0.1', 10000))
        self.addCleanup(self.client.close)
        self.run_ids = count(1)

    async def record(self, messages, info):
        self.wire.append((list(messages), info))
        yield 'Done.'

    def run_chat(
        self, *, headers=None, messages=None, context=None, tools=(), resume=None
    ):
        body = {
            'threadId': 'same-thread',
            'runId': f'run-{next(self.run_ids)}',
            'state': {},
            'messages': [USER] if messages is None else messages,
            'context': guidance() if context is None else context,
            'tools': list(tools),
            'forwardedProps': {},
            'protocolVersion': '1.0',
        }
        if resume is not None:
            body['resume'] = resume
        return self.client.post(
            PATH,
            json=body,
            headers={'Accept': 'text/event-stream', **(headers or {})},
        )

    def assert_finished(self, response):
        self.assertEqual(response.status_code, 200, response.text)
        events = [
            json.loads(line[5:])
            for line in response.text.splitlines()
            if line.startswith('data:')
        ]
        types = [event['type'] for event in events]
        self.assertIn('RUN_FINISHED', types, response.text)
        self.assertNotIn('RUN_ERROR', types, response.text)
        return events

    def assert_guidance(self, *, role=None, tools=None, trusted=False):
        messages, info = self.wire[-1]
        parts = [
            part
            for message in messages
            if isinstance(message, ModelRequest)
            for part in message.parts
        ]
        public_roles = [
            part.content
            for part in parts
            if isinstance(part, UserPromptPart)
            and str(part.content).startswith('Application-provided role:')
        ]
        self.assertEqual(
            public_roles,
            [f'Application-provided role: {role}'] if role and not trusted else [],
        )
        for value in ('role-alpha', 'role-beta', 'guidance-alpha', 'guidance-beta'):
            self.assertEqual(
                (info.instructions or '').count(value),
                int(trusted and value in (role, tools)),
            )
        return parts, info

    def test_trusted_ingress_applies_current_guidance_to_handback_and_clears(self):
        os.environ['AG_UI_TRUSTED_INGRESS'] = 'true'
        frontend = {
            'name': 'frontend',
            'description': 'Runs on the client',
            'parameters': {'type': 'object'},
        }
        call = tool_call('frontend', 'frontend-id')
        result = {
            'id': 'result',
            'role': 'tool',
            'toolCallId': 'frontend-id',
            'content': 'Tool done.',
        }

        with agentic_chat.agent.override(model=self.model):
            first = self.run_chat(tools=[frontend])
            self.assert_finished(first)
            self.assert_guidance(
                role='role-alpha', tools='guidance-alpha', trusted=True
            )
            with capture_run_messages() as history:
                handback = self.run_chat(
                    messages=[USER, call, result],
                    tools=[frontend],
                    context=guidance('role-beta', 'guidance-beta'),
                )
            self.assert_finished(handback)
            parts, info = self.assert_guidance(
                role='role-beta', tools='guidance-beta', trusted=True
            )
            self.assertEqual(
                [p.tool_call_id for p in parts if isinstance(p, ToolReturnPart)],
                ['frontend-id'],
            )
            self.assertEqual(
                {t.name for t in info.function_tools}, {STOCK_TOOL, 'frontend'}
            )
            self.assertNotIn('role-beta', repr(history) + handback.text)
            self.assertNotIn('guidance-beta', repr(history) + handback.text)

            legacy = {
                'id': 'standing-role:old',
                'role': 'system',
                'content': 'role-alpha',
            }
            with self.assertWarnsRegex(UserWarning, 'stripped'):
                self.assert_finished(self.run_chat(messages=[legacy, USER], context=[]))
            self.assert_guidance(trusted=True)

    def test_anonymous_handback_sends_only_transient_user_role(self):
        call = tool_call('frontend', 'frontend-id')
        result = {
            'id': 'result',
            'role': 'tool',
            'toolCallId': 'frontend-id',
            'content': 'Tool done.',
        }
        with (
            agentic_chat.agent.override(model=self.model),
            capture_run_messages() as history,
        ):
            response = self.run_chat(
                messages=[USER, call, result],
                headers={
                    'X-Forwarded-For': '10.0.0.1',
                    'Authorization': 'Bearer arbitrary',
                },
            )
        self.assert_finished(response)
        parts, _ = self.assert_guidance(role='role-alpha')
        self.assertEqual(
            [p.tool_call_id for p in parts if isinstance(p, ToolReturnPart)],
            ['frontend-id'],
        )
        self.assertNotIn('role-alpha', repr(history) + response.text)
        self.assertNotIn('guidance-alpha', repr(self.wire) + response.text)

    def test_openai_wire_keeps_guidance_in_the_correct_channel(self):
        tool = {
            'name': 'frontend',
            'description': 'Runs on the client',
            'parameters': {'type': 'object'},
        }
        messages = [
            USER,
            tool_call('frontend', 'frontend-id'),
            {
                'id': 'result',
                'role': 'tool',
                'toolCallId': 'frontend-id',
                'content': 'Tool done.',
            },
        ]
        with capture_openai_requests() as (base_url, requests):
            provider = OpenAIProvider(base_url=base_url, api_key='sk-test')
            model = OpenAIResponsesModel('gpt-4o-mini', provider=provider)
            with agentic_chat.agent.override(model=model):
                for trusted in (True, False):
                    with self.subTest(trusted=trusted):
                        os.environ['AG_UI_TRUSTED_INGRESS'] = str(trusted).lower()
                        before = len(requests)
                        self.assert_finished(
                            self.run_chat(messages=messages, tools=[tool])
                        )
                        self.assertEqual(len(requests), before + 1)
                        request = requests[-1]
                        instructions = request.get('instructions') or ''
                        self.assertEqual(instructions.count('role-alpha'), int(trusted))
                        self.assertEqual(
                            instructions.count('guidance-alpha'), int(trusted)
                        )
                        user_input = [
                            item
                            for item in request['input']
                            if item.get('role') == 'user'
                        ]
                        self.assertEqual(
                            json.dumps(user_input).count('role-alpha'), int(not trusted)
                        )
                        self.assertEqual(json.dumps(request).count('role-alpha'), 1)
                        self.assertEqual(
                            json.dumps(request).count('guidance-alpha'), int(trusted)
                        )
                        self.assertEqual(
                            [
                                item['type']
                                for item in request['input']
                                if item.get('call_id') == 'frontend-id'
                            ],
                            ['function_call', 'function_call_output'],
                        )

    def test_duplicate_and_blank_values_clear_independently(self):
        os.environ['AG_UI_TRUSTED_INGRESS'] = 'true'
        with agentic_chat.agent.override(model=self.model):
            with self.assertLogs('server.run_guidance', level='WARNING') as logs:
                self.assert_finished(
                    self.run_chat(
                        context=[
                            *guidance('role-alpha', 'guidance-alpha'),
                            {'description': ROLE, 'value': 'role-beta'},
                        ]
                    )
                )
            self.assertEqual(
                logs.output,
                [
                    f'WARNING:server.run_guidance:Ignoring duplicate run guidance: {ROLE}'
                ],
            )
            self.assert_guidance(tools='guidance-alpha', trusted=True)
            self.assert_finished(self.run_chat(context=guidance('role-beta', ' \n ')))
            self.assert_guidance(role='role-beta', trusted=True)

    def test_configured_token_protects_runs_and_capability(self):
        os.environ.update(
            AG_UI_GUIDANCE_TOKEN='local-test-key', AG_UI_TRUSTED_INGRESS='true'
        )
        capabilities = f'{PATH}/capabilities'
        headers = {'Authorization': 'Bearer local-test-key'}
        self.assertEqual(self.client.get(capabilities).status_code, 401)
        self.assertEqual(
            self.run_chat(headers={'Authorization': 'Bearer wrong'}).status_code, 401
        )
        self.assertEqual(self.wire, [])
        with agentic_chat.agent.override(model=self.model):
            self.assert_finished(self.run_chat(headers=headers))
        self.assert_guidance(role='role-alpha', tools='guidance-alpha', trusted=True)
        response = self.client.get(capabilities, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()['custom']['openbot.runGuidance'], {'version': 1}
        )

    def test_public_capability_and_opt_out(self):
        capabilities = f'{PATH}/capabilities'
        response = self.client.get(capabilities)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()['custom']['openbot.runGuidance'], {'version': 1}
        )
        os.environ.update(AG_UI_RUN_GUIDANCE='false', AG_UI_TRUSTED_INGRESS='true')
        self.assertEqual(self.client.get(capabilities).status_code, 404)
        with agentic_chat.agent.override(model=self.model):
            self.assert_finished(self.run_chat())
        self.assert_guidance()

    def test_invalid_body_retains_validation_response(self):
        response = self.client.post(PATH, json={'context': 'invalid'})
        self.assertEqual(response.status_code, 422, response.text)
        self.assertIsInstance(response.json(), list)

    @unittest.skipUnless(
        'resume' in RunAgentInput.model_fields, 'AG-UI SDK has no native resume'
    )
    def test_native_resume_keeps_pending_tool_and_uses_updated_guidance(self):
        os.environ['AG_UI_TRUSTED_INGRESS'] = 'true'
        calls = []

        async def approve_then_reply(messages, info):
            self.wire.append((list(messages), info))
            if calls:
                yield 'Done.'
            else:
                yield {
                    0: DeltaToolCall(
                        name='approved_action',
                        json_args='{}',
                        tool_call_id='approval-id',
                    )
                }

        agent = Agent(
            FunctionModel(stream_function=approve_then_reply),
            instructions='Existing agent instructions.',
            output_type=[str, DeferredToolRequests],
        )

        @agent.tool_plain(requires_approval=True)
        def approved_action() -> str:
            calls.append('executed')
            return 'approved result'

        with patch.object(agentic_chat, 'agent', agent):
            interrupted = self.run_chat()
            events = self.assert_finished(interrupted)
            self.assertEqual(calls, [])
            self.assert_guidance(
                role='role-alpha', tools='guidance-alpha', trusted=True
            )
            finished = next(
                event for event in events if event['type'] == 'RUN_FINISHED'
            )
            interrupt_id = finished['outcome']['interrupts'][0]['id']
            resumed = self.run_chat(
                messages=[USER, tool_call('approved_action', 'approval-id')],
                context=guidance('role-beta', 'guidance-beta'),
                resume=[
                    {
                        'interruptId': interrupt_id,
                        'status': 'resolved',
                        'payload': {'approved': True},
                    }
                ],
            )
            self.assert_finished(resumed)
        self.assertEqual(calls, ['executed'])
        parts, info = self.assert_guidance(
            role='role-beta', tools='guidance-beta', trusted=True
        )
        self.assertIn('Existing agent instructions.', info.instructions)
        self.assertEqual(
            [p.tool_call_id for p in parts if isinstance(p, ToolReturnPart)],
            ['approval-id'],
        )

    def test_anonymous_role_is_reapplied_after_a_server_tool(self):
        async def call_tool_then_reply(messages, info):
            self.wire.append((list(messages), info))
            self.assert_guidance(role='role-alpha')
            if len(self.wire) == 1:
                yield {
                    0: DeltaToolCall(
                        name=STOCK_TOOL, json_args='{}', tool_call_id='time-id'
                    )
                }
            else:
                yield 'Done.'

        model = FunctionModel(stream_function=call_tool_then_reply)
        with (
            agentic_chat.agent.override(model=model),
            capture_run_messages() as history,
        ):
            response = self.run_chat()
        self.assert_finished(response)
        self.assertEqual(len(self.wire), 2)
        parts, _ = self.assert_guidance(role='role-alpha')
        self.assertEqual(
            [part.tool_call_id for part in parts if isinstance(part, ToolReturnPart)],
            ['time-id'],
        )
        self.assertNotIn('role-alpha', repr(history) + response.text)

    def test_overlapping_requests_keep_their_own_guidance(self):
        os.environ['AG_UI_TRUSTED_INGRESS'] = 'true'
        both_running = Barrier(2)
        seen = {}

        async def record(messages, info):
            await asyncio.to_thread(both_running.wait, 5)
            prompt = next(
                part.content
                for message in messages
                if isinstance(message, ModelRequest)
                for part in message.parts
                if isinstance(part, UserPromptPart)
            )
            seen[prompt] = info.instructions or ''
            yield 'Done.'

        def send(label):
            return self.run_chat(
                messages=[{**USER, 'content': label}],
                context=guidance(f'role-{label}', f'guidance-{label}'),
            )

        agent = Agent(FunctionModel(stream_function=record))
        with patch.object(agentic_chat, 'agent', agent), ThreadPoolExecutor(2) as pool:
            for response in pool.map(send, ('alpha', 'beta')):
                self.assert_finished(response)
        for label, other in (('alpha', 'beta'), ('beta', 'alpha')):
            self.assertIn(f'role-{label}', seen[label])
            self.assertIn(f'guidance-{label}', seen[label])
            self.assertNotIn(f'role-{other}', seen[label])
            self.assertNotIn(f'guidance-{other}', seen[label])
