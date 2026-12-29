import hmac
import os

import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Request

from ag_ui_crewai.endpoint import add_crewai_flow_fastapi_endpoint, add_crewai_crew_fastapi_endpoint
from .crew_chat import CrewChatCrew
from .agentic_chat import AgenticChatFlow
from .backend_tool_rendering import BackendToolRenderingFlow
from .human_in_the_loop import HumanInTheLoopFlow
from .tool_based_generative_ui import ToolBasedGenerativeUIFlow
from .agentic_generative_ui import AgenticGenerativeUIFlow
from .shared_state import SharedStateFlow
from .predictive_state_updates import PredictiveStateUpdatesFlow
from .error_flow import ErrorFlow
from .interrupt_flow import InterruptFlow
from .a2ui_dynamic_schema import A2UIDynamicSchemaFlow
from .a2ui_recovery import A2UIRecoveryFlow
from .a2ui_fixed_schema import A2UIFixedSchemaFlow
from .agentic_chat_multimodal import AgenticChatMultimodalFlow
from .agentic_chat_reasoning import AgenticChatReasoningFlow
from .conversational import CONVERSATIONAL_FLOW_TYPES
from .generative_ui import GenerativeUIFlow

guidance_token = os.environ.get("AG_UI_GUIDANCE_TOKEN", "").strip()


def require_agent_credential(request: Request) -> None:
    scheme, _, credential = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(
        credential.lstrip().encode(), guidance_token.encode()
    ):
        raise HTTPException(status_code=401, detail="Invalid agent credential")


# The routes share CrewAI's pending feedback store. Apply the credential to
# the whole API so another Flow endpoint cannot open the same pending state.
app = FastAPI(
    title="CrewAI Dojo Example Server",
    dependencies=[Depends(require_agent_credential)] if guidance_token else None,
)
guidance_options = {
    "enable_run_guidance": os.environ.get("AG_UI_RUN_GUIDANCE") != "false",
    "trusted_ingress": bool(guidance_token) or os.environ.get("AG_UI_TRUSTED_INGRESS") == "true",
}

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=AgenticChatFlow(),
    path="/agentic_chat",
    **guidance_options,
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=BackendToolRenderingFlow(),
    path="/backend_tool_rendering",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=HumanInTheLoopFlow(),
    path="/human_in_the_loop",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=ToolBasedGenerativeUIFlow(),
    path="/tool_based_generative_ui",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=AgenticGenerativeUIFlow(),
    path="/agentic_generative_ui",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=SharedStateFlow(),
    path="/shared_state",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=PredictiveStateUpdatesFlow(),
    path="/predictive_state_updates",
)

add_crewai_crew_fastapi_endpoint(
    app=app,
    crew=CrewChatCrew(),
    path="/crew_chat",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=ErrorFlow(),
    path="/error_flow",
)

# emit_interrupt_outcome=True: CopilotKit v2 `useInterrupt` (>=1.61.2) resumes
# from the standard RUN_FINISHED.outcome. With the default (legacy on_interrupt
# only) its resolve() does not round-trip a RunAgentInput.resume[], so the run
# re-kicks off and re-pauses in a loop. Enable the outcome for modern clients.
add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=InterruptFlow(),
    path="/interrupt",
    emit_interrupt_outcome=True,
    **guidance_options,
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=A2UIDynamicSchemaFlow(),
    path="/a2ui_dynamic_schema",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=A2UIRecoveryFlow(),
    path="/a2ui_recovery",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=A2UIFixedSchemaFlow(),
    path="/a2ui_fixed_schema",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=AgenticChatMultimodalFlow(),
    path="/agentic_chat_multimodal",
)

add_crewai_flow_fastapi_endpoint(
    app=app,
    flow=AgenticChatReasoningFlow(),
    path="/agentic_chat_reasoning",
)

# Both generative UI demos share one flow; each feature keeps its own route.
for feature in ("generative_ui_markdown", "generative_ui_tool"):
    add_crewai_flow_fastapi_endpoint(
        app=app,
        flow=GenerativeUIFlow(),
        path=f"/{feature}",
    )

for feature, flow_type in CONVERSATIONAL_FLOW_TYPES.items():
    add_crewai_flow_fastapi_endpoint(
        app=app,
        flow=flow_type(),
        path=f"/conversational_flows/{feature}",
        conversational=True,
        emit_interrupt_outcome=feature == "interrupt",
    )


def main() -> int:
    """Serve the dojo. ``agents/__init__.py`` has already opted out of telemetry.

    The uvicorn target stays an import string: under ``reload=True`` this process is
    only the supervisor, and handing it the string lets the worker that serves traffic
    be the one that builds the app, once.
    """
    port = int(os.getenv("PORT", "8000"))
    uvicorn.run(
        "agents.dojo:app",
        host="0.0.0.0",
        port=port,
        reload=True,
    )
    return 0
