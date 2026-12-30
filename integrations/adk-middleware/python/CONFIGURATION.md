# ADK Middleware Configuration Guide

This guide covers all configuration options for the ADK Middleware.

## Table of Contents

- [Basic Configuration](#basic-configuration)
- [App and User Identification](#app-and-user-identification)
- [Session Management](#session-management)
- [Service Configuration](#service-configuration)
- [Memory Configuration](#memory-configuration)
- [Timeout Configuration](#timeout-configuration)
- [Concurrent Execution Limits](#concurrent-execution-limits)
- [FastAPI Integration](#fastapi-integration)

## Basic Configuration

The ADKAgent class is the main entry point for configuring the middleware. Here are the key parameters:

```python
from ag_ui_adk import ADKAgent, AGUIToolset
from google.adk.agents import Agent

# Create your ADK agent
my_agent = Agent(
    name="assistant",
    instruction="You are a helpful assistant."
    tools=[
        AGUIToolset(), # Add the tools provided by the AG-UI client
    ]
)

# Basic middleware configuration
agent = ADKAgent(
    adk_agent=my_agent,              # Required: The ADK agent to embed
    app_name="my_app",               # Required: Application identifier
    user_id="user123",               # Required: User identifier
    session_timeout_seconds=1200,    # Optional: Session timeout (default: 20 minutes)
    cleanup_interval_seconds=300,    # Optional: Cleanup interval (default: 5 minutes)
    max_sessions_per_user=10,        # Optional: Max sessions per user (default: None, unlimited)
    use_in_memory_services=True,     # Optional: Use in-memory services (default: True)
    execution_timeout_seconds=600,   # Optional: Execution timeout (default: 10 minutes)
    tool_timeout_seconds=300,        # Optional: Tool timeout (default: 5 minutes)
    max_concurrent_executions=5      # Optional: Max concurrent executions (default: 5)
)
```

## App and User Identification

There are two approaches for identifying applications and users:

### Static Identification

Best for single-tenant applications:

```python
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",      # Static app name
    user_id="static_user"   # Static user ID
)
```

### Dynamic Identification

Recommended for multi-tenant applications. Do not trust client-supplied context
or state for identity: the client controls them. Take the user ID from the
authenticated request instead:

```python
from fastapi import FastAPI, HTTPException, Request
from ag_ui.core import RunAgentInput
from ag_ui_adk import ADKAgent, add_adk_fastapi_endpoint


async def extract_identity(request: Request, input_data: RunAgentInput) -> dict:
    """Take the user ID from a header set by your authenticating gateway."""
    user_id = request.headers.get("x-user-id")
    if not user_id:
        raise HTTPException(status_code=401)
    return {"user_id": user_id}


agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id_extractor=lambda input: input.state["user_id"],
)

app = FastAPI()
add_adk_fastapi_endpoint(
    app, agent, "/chat",
    extract_state_from_request=extract_identity,
)
```

### Using Request Headers for Identity

To take the user ID from a trusted request header (for example one set by an
authenticating gateway), read it from `request.headers` in a custom
`extract_state_from_request` and write it as a top-level state key. Values that
the extractor returns replace client-supplied state keys with the same name.
If the header is missing, reject the request so that the run never falls back
to a shared or client-supplied identity:

```python
from fastapi import FastAPI, HTTPException, Request
from ag_ui.core import RunAgentInput
from ag_ui_adk import ADKAgent, add_adk_fastapi_endpoint


async def extract_identity(request: Request, input_data: RunAgentInput) -> dict:
    # The request header is the only source of the user ID.
    user_id = request.headers.get("x-user-id")
    if not user_id:
        raise HTTPException(status_code=401)
    return {"user_id": user_id}


agent = ADKAgent(
    adk_agent=my_agent,
    user_id_extractor=lambda input: input.state["user_id"],
)

app = FastAPI()
add_adk_fastapi_endpoint(
    app, agent, "/chat",
    extract_state_from_request=extract_identity,
)
```

Do not read identity or authorization data from client-supplied run state. With
`extract_headers` (see [Header Extraction](#header-extraction)), only the
`state.headers` keys of the configured headers come from the request; all other
`state.headers` keys are client-supplied.

## Session Management

Sessions are managed automatically by the singleton `SessionManager`. Configuration options include:

```python
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",

    # Session configuration
    session_timeout_seconds=1200,    # Session expires after 20 minutes of inactivity
    cleanup_interval_seconds=300,    # Cleanup runs every 5 minutes
    max_sessions_per_user=10         # Maximum concurrent sessions per user
)
```

### Session Lifecycle

1. **Creation**: New session created on the first request for a thread, unless an existing mapped or native session is found (see [Continuing native ADK sessions](USAGE.md#continuing-native-adk-sessions))
2. **Maintenance**: Session kept alive with each interaction
3. **Timeout**: Session marked for cleanup after timeout period
4. **Cleanup**: Expired sessions removed during cleanup intervals
5. **Memory**: If memory service configured, expired sessions saved to memory before cleanup deletes or untracks them

Cleanup and eviction never delete a session without the `_ag_ui_thread_id` stamp (one created outside the middleware, or by a version before the 0.4.1 release of 2026-01-06); they only stop tracking it. Only sessions this process tracks expire: those `SessionManager.get_or_create_session()` returned in this process, which includes every session a run creates. A session a run continues (for example, after a restart) is not tracked by that process, unless the run found it after the session cached for the thread was gone.

### Disabling Cleanup and Session Tracking

The cleanup task reads every tracked session from the session service on each
interval. With a persistent session service (for example `DatabaseSessionService`)
where sessions should be kept, that is load on the database for nothing. Two
options turn it off:

```python
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    session_service=DatabaseSessionService(db_url="postgresql://..."),

    # Sessions never expire: the cleanup task is never started.
    # Sessions are still tracked in memory, so max_sessions_per_user keeps working.
    session_timeout_seconds=None,

    # Or go further: no in-memory session index and no cleanup task.
    track_sessions=False,
)
```

With `track_sessions=False`, `max_sessions_per_user` cannot be set (a `ValueError`
is raised), and `SessionManager.get_session_count()`, `get_user_session_count()`
and `bulk_update_user_state()` see no sessions. Sessions stay in the session
service until something else deletes them. Per-run behaviour is unchanged:
session lookup, state updates and processed-message tracking still work.

If you pass your own `session_manager=`, set these options on the `SessionManager`
instead; `ADKAgent` ignores its own session-cleanup arguments in that case.

### State and Session Mapping

#### Thread ID → Session ID

Each `threadId` from `RunAgentInput` corresponds to one ADK session within an app and user, maintaining conversation continuity across multiple runs. By default, a session the middleware creates gets a backend-generated `session_id` and records the thread in its `_ag_ui_thread_id` state. With `use_thread_id_as_session_id=True`, the `session_id` is the `threadId` when the backend accepts it and no other thread's session has that ID. When no session is mapped to the thread, an existing native session whose `session_id` is the `threadId` is continued, unless it is mapped to another thread or stamped by another app. On a backend that can list sessions, it is continued only when `list_sessions` returns it for the current user, in the default mode and on Vertex AI in both modes. A backend that cannot list sessions reads it directly, except on Vertex AI, where it is not found. See [Continuing native ADK sessions](USAGE.md#continuing-native-adk-sessions) and [Thread ID vs Session ID Mapping](USAGE.md#thread-id-vs-session-id-mapping).

#### Initial State

The `state` field in `RunAgentInput` initializes and synchronizes session state:

- **New Session**: `state` becomes the initial ADK session state
- **Existing Session**: `state` is merged with existing session state on each request

This enables passing frontend context (user preferences, selected items, UI state) to the backend agent before execution begins.

#### Initial History

`RunAgentInput.messages` is the complete history the client shows. On the first run of a thread that has no ADK session yet, the messages before the latest user message are written into the new session, so the model sees them and later runs keep them. This covers a conversation started from something that happened elsewhere, such as a greeting or earlier turns imported from another system.

- Assistant turns are attributed to the root agent.
- A tool call is kept only together with its result, since Gemini rejects one without the other.
- ADK protocol calls (`adk_request_confirmation`, `adk_request_credential`, `adk_request_input`) and the middleware's `confirm_changes` are left out, as are system, developer, reasoning and activity messages.
- An existing session is the source of truth: history sent for a thread that already has a session is not written into it.

Set `seed_first_run_history=False` to start a new session from the latest user message only.

## Service Configuration

The middleware supports both in-memory (development) and persistent (production) services:

### Development Configuration

Uses in-memory implementations for all services:

```python
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    use_in_memory_services=True  # Default behavior
)
```

### Production Configuration

Use persistent Google Cloud services:

```python
from google.adk.artifacts import GCSArtifactService
from google.adk.memory import VertexAIMemoryService
from google.adk.auth.credential_service import SecretManagerService

agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    artifact_service=GCSArtifactService(),        # Google Cloud Storage
    memory_service=VertexAIMemoryService(),       # Vertex AI Memory
    credential_service=SecretManagerService(),    # Secret Manager
    use_in_memory_services=False                  # Don't use in-memory defaults
)
```

### Custom Service Implementation

You can also provide custom service implementations:

```python
from google.adk.sessions import BaseSessionService
from google.adk.artifacts import BaseArtifactService
from google.adk.memory import BaseMemoryService
from google.adk.auth.credential_service import BaseCredentialService

class CustomSessionService(BaseSessionService):
    # Your implementation
    pass

agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    session_service=CustomSessionService(),
    use_in_memory_services=False
)
```

## Memory Configuration

### Automatic Session Memory

When a memory service is provided, expired sessions are automatically preserved:

```python
from google.adk.memory import VertexAIMemoryService

agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    memory_service=VertexAIMemoryService(),  # Enables automatic session memory
    use_in_memory_services=False
)

# Session preservation flow (for sessions this process tracks):
# 1. Session expires after timeout
# 2. Session data added to memory via memory_service.add_session_to_memory()
# 3. Session deleted from the session service, if the middleware created it
#    (it has the _ag_ui_thread_id stamp) and delete_session_on_cleanup=True;
#    otherwise kept and only untracked
# 4. Historical context available for future conversations
```

### Memory Tools Integration

To enable memory functionality in your agents, add ADK's memory tools:

```python
from google.adk.agents import Agent
from google.adk import tools as adk_tools

# Add memory tools to the ADK agent (not ADKAgent)
my_agent = Agent(
    name="assistant",
    model="gemini-3.5-flash",
    instruction="You are a helpful assistant.",
    tools=[
        AGUIToolset(), # Add the tools provided by the AG-UI client
        adk_tools.preload_memory_tool.PreloadMemoryTool(), # Memory tools here
    ]
)

# Create middleware with memory service
adk_agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    memory_service=VertexAIMemoryService()  # Memory service for session storage
)
```

**⚠️ Important**: The `tools` parameter belongs to the ADK agent, not the ADKAgent middleware.

### Testing Memory Configuration

For testing memory functionality with shorter timeouts:

```python
# Testing configuration with quick timeouts
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",
    memory_service=VertexAIMemoryService(),
    session_timeout_seconds=60,      # 1 minute timeout for testing
    cleanup_interval_seconds=30      # 30 second cleanup for testing
)
```

## Timeout Configuration

Configure various timeout settings:

```python
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",

    # Timeout settings
    session_timeout_seconds=1200,     # Session inactivity timeout (default: 20 min)
    execution_timeout_seconds=600,    # Execution inactivity timeout (default: 10 min)
    tool_timeout_seconds=300          # Tool execution timeout (default: 5 min)
)
```

### Timeout Hierarchy

1. **Tool Timeout**: Applied to individual tool executions
2. **Execution Timeout**: Inactivity timeout for active runs (resets on each queued non-sentinel event; no separate total-duration limit is supported yet). Completed runs with finished producers still expire from `start_time` so pause slots release capacity on the existing schedule.
3. **Session Timeout**: Applied to user session inactivity

> **Migration note.** Previously, `execution_timeout_seconds` checked total run age during empty polls and capacity sweeps. Periodic events can now keep a run active indefinitely.
>
> If you need an overall time budget, apply one deadline to the entire loop, including event handling. Use `aclosing` so a timeout, exception, or early `break` closes the stream. This example works on Python 3.10 and later.
>
> ~~~python
> import asyncio
> from contextlib import aclosing
>
> async def consume():
>     async with aclosing(agent.run(run_input)) as events:
>         async for event in events:
>             await handle_event(event)
>
> await asyncio.wait_for(consume(), timeout=600)
> ~~~
>
> On Python 3.11+, you can instead wrap `await consume()` in `async with asyncio.timeout(600)`. With AnyIO, put `with anyio.fail_after(600)` around the loop inside `aclosing` so the stream closes outside the expired cancel scope. Closing an unfinished stream requests producer cancellation and waits for cleanup, which can finish after the deadline.

## Concurrent Execution Limits

Control resource usage with execution limits:

```python
agent = ADKAgent(
    adk_agent=my_agent,
    app_name="my_app",
    user_id="user123",

    # Concurrency settings
    max_concurrent_executions=5,     # Max concurrent agent executions (default: 5)
    max_sessions_per_user=10         # Max sessions per user (default: None, unlimited)
)
```

### Resource Management

- Prevents resource exhaustion from runaway executions
- Automatic cleanup of stale executions
- Queue management for tool events
- Proper task cancellation on timeout

## Environment Variables

Some configurations can be set via environment variables:

```bash
# Google API credentials
export GOOGLE_API_KEY="your-api-key"

# ADK middleware URL (for Dojo app)
export ADK_MIDDLEWARE_URL="http://localhost:8000"
```

## FastAPI Integration

When using with FastAPI, configure the endpoint:

```python
from fastapi import FastAPI
from ag_ui_adk import add_adk_fastapi_endpoint

app = FastAPI()

# Add endpoint with custom path
add_adk_fastapi_endpoint(
    app,
    agent,
    path="/chat"  # Custom endpoint path
)

# Multiple agents on different endpoints
add_adk_fastapi_endpoint(app, general_agent, path="/agents/general")
add_adk_fastapi_endpoint(app, technical_agent, path="/agents/technical")
```

> **Note:** If you call `add_adk_fastapi_endpoint` several times on one app,
> give every call the same `dependencies`. The helper registers
> `POST /agents/state` at a fixed path, and FastAPI uses only the first
> registration of a path. If the calls pass different `dependencies`, the guard
> of the first call (or the absence of a guard) applies to `/agents/state` for
> all agents. The same applies to `/capabilities` when two calls use the same
> `path`.

### Endpoint Agent Resolver

Configure `agent_resolver` when one endpoint needs to dispatch to different
`ADKAgent` instances per request:

```python
from ag_ui_adk import add_adk_fastapi_endpoint


async def extract_tenant_state(request, input_data):
    return {"tenant": request.headers.get("x-tenant")}


async def agent_resolver(request, input_data):
    state = input_data.state if isinstance(input_data.state, dict) else {}
    if state.get("tenant") == "enterprise":
        return enterprise_agent
    return None  # Use the default agent


add_adk_fastapi_endpoint(
    app,
    default_agent,
    path="/chat",
    extract_state_from_request=extract_tenant_state,
    agent_resolver=agent_resolver,
)
```

Resolver behavior:
- Runs after `extract_state_from_request` or legacy `extract_headers` has
  merged request-derived state into `input_data.state`
- Receives the FastAPI `Request` and the post-extraction `RunAgentInput`
- Must return an `ADKAgent` instance or `None`
- Applies to the run endpoint, `/chat/capabilities`, and `/agents/state`
- Falls back to the default agent when it returns `None`

For `/chat/capabilities` and `/agents/state`, the middleware constructs a
synthetic `RunAgentInput` before calling the resolver. Those requests should be
routed from the FastAPI `Request` or extractor-populated state, not from
tool-history messages or arbitrary run-body state.

For trusted tenant, authorization, or data-boundary routing, read from
`request.headers` directly or use a custom `extract_state_from_request` that
writes authoritative top-level routing keys. With legacy `extract_headers`, a
configured header decides its `state.headers` key and a value the run body sent
under that key is dropped; other `state.headers` keys remain client-supplied.

This is useful for tenant routing, request-header routing, and agent registries
where each target owns a separate middleware configuration. It does not replace
ADK's `sub_agents` delegation model inside a single ADK application.

For tool-result resumption, prefer resolving the latest tool result back to the
agent that emitted the matching tool call before applying normal request-state
routing:

```python
from ag_ui_adk import resolve_agent_from_message_history

AGENT_REGISTRY = {
    "default": default_agent,
    "support": support_agent,
    "billing": billing_agent,
}


async def agent_resolver(request, input_data):
    history_agent = resolve_agent_from_message_history(
        input_data.messages,
        AGENT_REGISTRY,
    )
    if history_agent is not None:
        return history_agent

    state = input_data.state if isinstance(input_data.state, dict) else {}
    return AGENT_REGISTRY.get(state.get("to_agent"))
```

`resolve_agent_from_message_history()` treats `AssistantMessage.name` as the
agent registry key, checks only the latest `ToolMessage`, and matches that
tool result to the prior assistant `tool_calls[].id`. Include every possible
tool-call origin in the registry, and preserve the assistant message and
`name` field in client-supplied histories when resumptions must be pinned to
their originating agent.

### Header Extraction

Extract HTTP headers into `state.headers` for use by extractors and agents:

```python
add_adk_fastapi_endpoint(
    app, agent, "/chat",
    extract_headers=["x-user-id", "x-tenant-id"]
)
```

**Transformation rules:**
- `x-` prefix is stripped: `x-user-id` → `user_id`
- Hyphens converted to underscores: `x-tenant-id` → `tenant_id`
- Missing headers are silently skipped
- A configured header decides its key: a `state.headers` value the client sent under that key is dropped, also when the header is missing

To take the user ID from a request header, do not read it from `state.headers`
in a `user_id_extractor`. Use a custom `extract_state_from_request` that reads
`request.headers` and writes a top-level `user_id` key, as shown in
[Using Request Headers for Identity](#using-request-headers-for-identity).

Client request:
```
POST /chat
x-user-id: user123
x-tenant-id: tenant456

{"state": {"foo": "bar"}, ...}
```

Agent receives:
```python
input.state = {
    "headers": {"user_id": "user123", "tenant_id": "tenant456"},
    "foo": "bar"
}
```

## Logging Configuration

Configure logging for debugging:

```python
import logging

# Configure logging level
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)

# Component-specific loggers
logging.getLogger('adk_agent').setLevel(logging.DEBUG)
logging.getLogger('event_translator').setLevel(logging.INFO)
logging.getLogger('session_manager').setLevel(logging.WARNING)
logging.getLogger('endpoint').setLevel(logging.ERROR)
```

See [LOGGING.md](./LOGGING.md) for detailed logging configuration.

## Best Practices

1. **Development**: Use in-memory services with default timeouts
2. **Testing**: Use shorter timeouts for faster iteration
3. **Production**: Use persistent services with appropriate timeouts
4. **Multi-tenant**: Use dynamic app/user extraction
5. **Resource Management**: Set appropriate concurrent execution limits
6. **Monitoring**: Configure logging appropriately for your environment

## Related Documentation

- [USAGE.md](./USAGE.md) - Usage examples and patterns
- [ARCHITECTURE.md](./ARCHITECTURE.md) - Technical architecture details
- [README.md](./README.md) - Quick start guide
