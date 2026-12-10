# @ag-ui/a2ui-toolkit

Framework-agnostic helpers for building A2UI subagent tools.

Each per-framework adapter (LangGraph, ADK, Mastra, …) composes these helpers
with its own framework-specific glue: tool decorator, runtime accessor, model
binding + invoke. Nothing in this package depends on any agent framework.

## Surface

- Constants: `A2UI_OPERATIONS_KEY`, `BASIC_CATALOG_ID`, `DEFAULT_SURFACE_ID`,
  `GENERATE_A2UI_TOOL_NAME`, `GENERATE_A2UI_TOOL_DESCRIPTION`,
  `GENERATE_A2UI_ARG_DESCRIPTIONS`
- Op builders: `createSurface`, `updateComponents`, `updateDataModel`
- `RENDER_A2UI_TOOL_DEF` — JSON schema for the inner structured-output tool
- State + history helpers: `buildContextPrompt`, `findPriorSurface`
- Prompt composer: `buildSubagentPrompt`
- High-level orchestration: `prepareA2UIRequest`, `buildA2UIEnvelope`
- Output wrappers: `assembleOps`, `wrapAsOperationsEnvelope`, `wrapErrorEnvelope`

## Custom validation

`validateA2UIComponents` checks structure: ids, the `root` component, child
references, bindings and, with a catalog, unknown components and missing
required props. It does not check prop values, which a renderer may still
reject (for example a `Text` `variant` outside its enum). Pass `validate` to add
that check; it runs only when every built-in check passes:

```ts
import { validateA2UIComponents, type A2UIValidateHook } from "@ag-ui/a2ui-toolkit";

const validate: A2UIValidateHook = ({ components }) =>
  components.flatMap((c, i) =>
    c.component === "Text" && c.variant === "body1"
      ? [{ path: `/components/${i}/variant`, message: "'body1' is not a Text variant" }]
      : [],
  );

validateA2UIComponents({ components, data, catalog, validate });
```

Return nothing (or `null`, or an empty list) to accept. To reject, return a
message, an issue `{ code?, path?, message }` (`A2UIValidationIssue`), or a list
of either. A message becomes `{ code: "custom_validation_failed", path:
"components", message }`; an issue keeps its own `path` and `code`. A thrown
error rejects with its message. The hook must be synchronous (a returned promise
rejects with `validate must be synchronous`) and may be called more than once
for the same payload, so keep it free of side effects.

`runA2UIGenerationWithRecovery({ validate })` runs the same hook on each attempt
and feeds its errors back to the sub-agent, like built-in ones. Give the same
hook to the middleware's `validate` option so the retry decision and the paint
gate agree; the [middleware guide](../../../../middlewares/a2ui-middleware/README.md#custom-render-validation)
shows a hook built on `@a2ui/web_core`.

## Custom tool names and middleware association

Custom generation-wrapper `toolName` values continue to work with the middleware's
default nesting behavior. If you opt into `a2uiGenerationToolNames` to distinguish
sibling calls with distinct message IDs, include all your wrapper names. See the
[middleware configuration guide](../../../../middlewares/a2ui-middleware/README.md#optional-sibling-call-disambiguation)
for examples and ancestry limitations.

## See also

The Python counterpart lives in
[`ag-ui-a2ui-toolkit`](../../../python/a2ui_toolkit) and exposes the same
surface in snake_case.
