"""Shared State feature."""

from __future__ import annotations

import hmac
import os
from contextvars import ContextVar

import uvicorn
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Request
from ag_ui_adk import ADKAgent, AGUIToolset, add_adk_fastapi_endpoint
from ag_ui.core import RunAgentInput, SystemMessage

# ADK imports
from google.adk.agents import LlmAgent

load_dotenv()

proxy_token = os.environ.get("A2A_MIDDLEWARE_ORCHESTRATOR_GUIDANCE_TOKEN", "").strip()
routing_instruction = ContextVar("a2a_routing_instruction", default="")


def from_middleware(request: Request) -> bool:
    authorization = request.headers.get("authorization", "")
    expected = f"Bearer {proxy_token}"
    return bool(proxy_token) and hmac.compare_digest(authorization.encode(), expected.encode())


def require_middleware(request: Request) -> None:
    if not from_middleware(request):
        raise HTTPException(status_code=401, detail="Invalid middleware credential")


def authorize_guidance(request: Request) -> bool:
    return from_middleware(request) and request.headers.get("x-a2a-guidance-authority") == "trusted"


async def extract_routing_instruction(request: Request, input: RunAgentInput) -> dict:
    # The authenticated middleware generated the first system message from its
    # routing configuration. Preserve it when ADK treats the caller's context
    # as ordinary guidance and removes incoming system messages.
    instruction = ""
    if not authorize_guidance(request) and input.messages:
        leading_message = input.messages[0]
        if isinstance(leading_message, SystemMessage):
            instruction = leading_message.content
    routing_instruction.set(instruction)
    return {}


def orchestrator_instruction(_context) -> str:
    base = "You are a helpful assistant. Please delegate as needed."
    routing = routing_instruction.get()
    return f"{base}\n\n{routing}" if routing else base


guidance_enabled = bool(proxy_token)

orchestrator_agent = LlmAgent(
    name="OrchestratorAgent",
    model="gemini-3.8-flash",
    instruction=orchestrator_instruction,
    # The A2A middleware adds send_message_to_a2a_agent as a client tool.
    tools=[AGUIToolset()],
)

# Create ADK middleware agent instance
adk_orchestrator_agent = ADKAgent(
    adk_agent=orchestrator_agent,
    app_name="orchestrator_app",
    user_id="demo_user",
    session_timeout_seconds=3600,
    use_in_memory_services=True,
    enable_run_guidance=guidance_enabled,
)

# Create FastAPI app
app = FastAPI(
    title="A2A Middleware Orchestrator Agent",
    dependencies=[Depends(require_middleware)] if proxy_token else [],
)

# Add the ADK endpoint
add_adk_fastapi_endpoint(
    app,
    adk_orchestrator_agent,
    path="/",
    authorize_guidance=authorize_guidance if guidance_enabled else None,
    extract_state_from_request=extract_routing_instruction if guidance_enabled else None,
)

if __name__ == "__main__":
    if not os.getenv("GOOGLE_API_KEY"):
        print("⚠️  Warning: GOOGLE_API_KEY environment variable not set!")
        print("   Set it with: export GOOGLE_API_KEY='your-key-here'")
        print("   Get a key from: https://makersuite.google.com/app/apikey")
        print()

    port = int(os.getenv("PORT", 9000))
    uvicorn.run(app, host="0.0.0.0", port=port)
