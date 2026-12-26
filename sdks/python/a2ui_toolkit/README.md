# ag-ui-a2ui-toolkit

Framework-agnostic helpers for building A2UI subagent tools.

Each per-framework adapter (LangGraph, ADK, Mastra, …) composes these helpers
with its own framework-specific glue: tool decorator, runtime accessor, model
binding + invoke. Nothing in this package depends on any agent framework.

## Surface

- Constants: `A2UI_OPERATIONS_KEY`, `BASIC_CATALOG_ID`, `DEFAULT_SURFACE_ID`,
  `GENERATE_A2UI_TOOL_NAME`, `GENERATE_A2UI_TOOL_DESCRIPTION`,
  `GENERATE_A2UI_ARG_DESCRIPTIONS`
- Op builders: `create_surface`, `update_components`, `update_data_model`
- `RENDER_A2UI_TOOL_DEF` — JSON schema for the inner structured-output tool
- State + history helpers: `build_context_prompt`, `find_prior_surface`
- Prompt composer: `build_subagent_prompt`
- High-level orchestration: `prepare_a2ui_request`, `build_a2ui_envelope`
- Output wrappers: `assemble_ops`, `wrap_as_operations_envelope`,
  `wrap_error_envelope`

## Custom validation

`validate_a2ui_components` checks structure only (ids, `root`, child references,
bindings and, with a catalog, unknown components and missing required props).
Pass `validate=` to add a check of your own, such as prop values against the
renderer's catalog schemas. It runs only when every built-in check passes and
is called with `{"components", "data"}`:

```python
def validate(payload):
    return [
        {"path": f"/components/{i}/variant", "message": "'body1' is not a Text variant"}
        for i, c in enumerate(payload["components"])
        if c.get("component") == "Text" and c.get("variant") == "body1"
    ]

validate_a2ui_components(components=components, data=data, catalog=catalog, validate=validate)
```

Return `None` or `[]` to accept. Any other value rejects: a message, an issue
dict `{"path"?, "message"}`, or a list of either. Each becomes
`{"code": "custom_validation_failed", "path": ..., "message": ...}`, with the
issue's `path` when it is a non-empty string and `"components"` otherwise.
Other keys, such as a renderer error's own `code`, are ignored, so a hook error
never passes for a built-in one. An item without a non-empty string `message`,
or a value such as `False` or `""`, still rejects, with the message
`A2UI validate hook reported an issue without a message`. Return a list, not a
tuple or a generator: either is one issue without a message, so a hook that
uses `yield` rejects every call. Return `None`, not `False` or
`""`, when there is nothing to report. A raised exception rejects with its
message; a returned one reads like an issue (its message, at its `path` when it
has a non-empty one). The hook must be synchronous (an awaitable, or an awaitable in the
returned list, rejects with `validate must be synchronous`) and may be called
more than once for the same payload, so keep it free of side effects.
`run_a2ui_generation_with_recovery` takes the same `validate=` and feeds its
errors back to the sub-agent.

## See also

The TypeScript counterpart lives in
[`@ag-ui/a2ui-toolkit`](../../typescript/packages/a2ui-toolkit) and exposes the
same surface in camelCase.
