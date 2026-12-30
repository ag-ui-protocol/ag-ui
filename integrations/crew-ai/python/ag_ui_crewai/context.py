import contextvars
from copy import deepcopy
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from crewai.flow.flow import Flow

flow_context: contextvars.ContextVar['Flow'] = contextvars.ContextVar('flow')


class _PropsBinding:
    """One run's props, shared by every context copied while the run is active."""

    def __init__(self, value: Any) -> None:
        self.value = value
        self.token: contextvars.Token | None = None


class _ForwardedPropsContext:
    """The current run's props, set by the run driver next to ``flow_context``.

    Worker threads and tasks inherit the binding with their copied context, and
    resetting a token does not reach those copies. ``reset`` therefore also clears
    the shared binding, so the props end with the run everywhere.
    """

    def __init__(self) -> None:
        self._current: contextvars.ContextVar[_PropsBinding] = contextvars.ContextVar(
            'forwarded_props'
        )

    def set(self, value: Any) -> _PropsBinding:
        binding = _PropsBinding(value)
        binding.token = self._current.set(binding)
        return binding

    def reset(self, binding: _PropsBinding | None) -> None:
        """End a binding. ``None`` means the run ended before it set one."""
        if binding is None:
            return
        binding.value = None
        self._current.reset(binding.token)

    def get(self) -> Any:
        binding = self._current.get(None)
        return None if binding is None else binding.value


forwarded_props_context = _ForwardedPropsContext()


def get_forwarded_props() -> Any:
    """Return a copy of the current request's ``forwardedProps``, as sent.

    Call it from Flow methods, crews and tools while a request runs. Reading a
    prop leaves Flow state unchanged. Outside a run, after it has ended, or when
    the request sent null, the result is an empty dict.
    """
    props = forwarded_props_context.get()
    return {} if props is None else deepcopy(props)
