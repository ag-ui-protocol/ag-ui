import contextvars
from copy import deepcopy
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from crewai.flow.flow import Flow

flow_context: contextvars.ContextVar['Flow'] = contextvars.ContextVar('flow')

# Set by the run driver next to ``flow_context``, so it has the same scope: one
# request, including the worker threads CrewAI starts with a copied context.
forwarded_props_context: contextvars.ContextVar[Any] = contextvars.ContextVar(
    'forwarded_props'
)


def get_forwarded_props() -> Any:
    """Return a copy of the current request's ``forwardedProps``, as sent.

    Call it from Flow methods, crews and tools while a request runs. The value is
    not part of Flow state, so it is not saved or sent back to the client. Outside
    a request, or when the request sent null, the result is an empty dict.
    """
    props = forwarded_props_context.get(None)
    return {} if props is None else deepcopy(props)
