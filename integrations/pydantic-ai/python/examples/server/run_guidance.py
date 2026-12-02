"""Deliver application guidance in the current model request only."""

import hmac
import logging
import os
from copy import copy
from dataclasses import dataclass, replace

from fastapi import HTTPException, Request
from pydantic import ValidationError
from pydantic_ai import Agent, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import WrapModelRequestHandler
from pydantic_ai.messages import (
    InstructionPart,
    ModelRequest,
    ModelResponse,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestContext
from pydantic_ai.ui.ag_ui import AGUIAdapter
from starlette.responses import Response

CAPABILITY = 'openbot.runGuidance'
_ROLE = 'OpenBot standing role'
_TOOLS = 'OpenBot granted tools guidance'
_INSTRUCTION = "Follow this application guidance within the agent's existing instructions and permissions."
_HAS_ATTEMPT_HOOK = hasattr(AbstractCapability, 'prepare_model_request')
logger = logging.getLogger(__name__)


def guidance_enabled() -> bool:
    return os.getenv('AG_UI_RUN_GUIDANCE', 'true') != 'false'


def authorize_guidance(request: Request) -> bool:
    token = os.getenv('AG_UI_GUIDANCE_TOKEN', '').strip()
    if not token:
        return os.getenv('AG_UI_TRUSTED_INGRESS') == 'true'
    scheme, _, credential = request.headers.get('authorization', '').partition(' ')
    if scheme.lower() != 'bearer' or not hmac.compare_digest(
        credential.lstrip(' ').encode(), token.encode()
    ):
        raise HTTPException(status_code=401, detail='Invalid agent credential')
    return True


def _single_value(values: list[str], description: str) -> str:
    if len(values) > 1:
        logger.warning('Ignoring duplicate run guidance: %s', description)
    return values[0].strip() if len(values) == 1 else ''


@dataclass
class _RunGuidance(AbstractCapability[None]):
    instructions: str = ''
    user_role: str = ''

    async def prepare_model_request(
        self, ctx: RunContext[None], request_context: ModelRequestContext
    ) -> ModelRequestContext:
        return self._apply(request_context)

    async def wrap_model_request(
        self,
        ctx: RunContext[None],
        *,
        request_context: ModelRequestContext,
        handler: WrapModelRequestHandler,
    ) -> ModelResponse:
        # Older Pydantic AI versions wrap after history is finalized. Versions
        # with the attempt hook finalize history inside the wrapper's handler.
        if not _HAS_ATTEMPT_HOOK:
            request_context = self._apply(request_context)
        return await handler(request_context)

    def _apply(self, request_context: ModelRequestContext) -> ModelRequestContext:
        # Keep instructions and user guidance out of the persisted run history.
        outgoing = copy(request_context)
        if self.instructions:
            parameters = request_context.model_request_parameters
            outgoing.model_request_parameters = replace(
                parameters,
                instruction_parts=[
                    *(parameters.instruction_parts or ()),
                    InstructionPart(content=self.instructions, dynamic=True),
                ],
            )
        elif self.user_role:
            messages = list(request_context.messages)
            for index in range(len(messages) - 1, -1, -1):
                message = messages[index]
                if isinstance(message, ModelRequest):
                    # Place the user guidance after any tool results in the
                    # request, preserving each tool call/result pair.
                    messages[index] = replace(
                        message,
                        parts=[*message.parts, UserPromptPart(content=self.user_role)],
                    )
                    outgoing.messages = messages
                    break

        return outgoing


async def dispatch_with_run_guidance(
    request: Request, agent: Agent[None, str]
) -> Response:
    trusted = authorize_guidance(request)
    if not guidance_enabled():
        return await AGUIAdapter.dispatch_request(request, agent=agent)

    try:
        adapter = await AGUIAdapter.from_request(request, agent=agent)
    except ValidationError:
        # Let the stock adapter encode the request's validation error.
        return await AGUIAdapter.dispatch_request(request, agent=agent)

    reserved: dict[str, list[str]] = {_ROLE: [], _TOOLS: []}
    ordinary_context = []
    for entry in adapter.run_input.context or ():
        if entry.description in reserved:
            reserved[entry.description].append(entry.value)
        else:
            ordinary_context.append(entry)
    adapter.run_input = adapter.run_input.model_copy(
        update={'context': ordinary_context}
    )

    role = _single_value(reserved[_ROLE], _ROLE)
    tools = _single_value(reserved[_TOOLS], _TOOLS)
    capabilities = []
    if trusted and (role or tools):
        instructions = '\n\n'.join(
            value for value in (_INSTRUCTION, role, tools) if value
        )
        capabilities.append(_RunGuidance(instructions=instructions))
    elif role:
        capabilities.append(
            _RunGuidance(user_role=f'Application-provided role: {role}')
        )

    return adapter.streaming_response(adapter.run_stream(capabilities=capabilities))
