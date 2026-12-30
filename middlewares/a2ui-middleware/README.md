# @ag-ui/a2ui-middleware

Middleware for streaming A2UI surfaces and generation recovery activities.

## Optional sibling-call disambiguation

Existing consumers need no configuration changes. By default, the middleware
preserves nested render ownership for all generation-wrapper names, including
custom names: retries and final success or failure replace one wrapper activity.

Some adapters give sibling tool calls distinct `parentMessageId` values. Message
IDs identify assistant messages, not parent tool calls, so these calls cannot be
distinguished reliably from nested renders. If your adapter does this, you can
opt into stricter association by listing your generation wrappers:

```ts
import { A2UIMiddleware } from "@ag-ui/a2ui-middleware";

const middleware = new A2UIMiddleware({
  a2uiGenerationToolNames: ["generate_a2ui", "create_dashboard"],
});
```

Include every outer generation wrapper used by your agent, including custom
adapter `toolName` values. These are not the inner render tools listed in
`a2uiToolNames`. With an explicit list, calls with distinct, nonempty message IDs
remain independent unless the preceding tool is a listed wrapper. This lets a
sibling dashboard render and a flight tool's result retain separate activities.
Use `a2uiGenerationToolNames: []` if your agent has no generation wrappers.

Omitting the option retains the legacy heuristic; an empty list opts into stricter
association with no known wrappers. When opting in, an omitted wrapper name can
cause its retries to get separate activities, leaving a failed attempt alongside
a successful render. There is no built-in wrapper list in this opt-in mode.

## Ancestry limitations

- Calls sharing a nonempty parent message ID remain siblings in either mode.
- Without the option, distinct-ID siblings can still be mistaken for nested
  calls and suppress valid output. This is the existing default behavior.
- Even with the option, distinct-ID siblings involving a listed wrapper such as
  `generate_a2ui` and a direct `render_a2ui` can still be combined incorrectly.
- Missing or empty message IDs retain heuristic nesting in either mode.
  Concurrent generation wrappers can also be associated with the most recent
  candidate rather than the actual parent.

Unambiguous automatic association requires adapters to provide parent-tool-call
ancestry or consistent sibling message identities. Neither tool arguments nor
`TOOL_CALL_END` (which ends argument streaming) reliably proves nesting.

### Automatic tool completion

When this middleware supplies a result for a render call made in the current run, it continues the downstream agent with that result and the original call ID. UI activity and results stay inside one public run. Other unresolved frontend calls, interruptions, cancellation, and errors stop continuation. New render chains are limited to ten rounds; exceeding that limit fails the stream. Historical calls are not executed again.

Failed middleware results carry `metadata["ag-ui:tool-result"].error`. The string marker (including an empty string) preserves error status through client history without changing the result payload. Claude SDK recovery reads this marker when no explicit tool-message `error` is present.

## Catalog protocol selection

The catalog the host registers decides which A2UI protocol the middleware
speaks. When the schema context entry (or a configured inline `schema`)
declares `protocolVersion: "1.0"`, the operations streamed for a nested
`render_a2ui` call carry `version: "1.0"` and the zero-config catalog fallback
is the 1.0 basic catalog. Without a declaration the middleware keeps emitting
`version: "v0.9"` exactly as before.

The streamed payload has to be written in the declared protocol. A 1.0 catalog
expects `{"@path": ...}` bindings and `{"@call": ...}` functions; a v0.9 catalog
expects `{"path": ...}` bindings. An attempt whose bindings contradict the
declaration is never painted (it reports a `protocol_mismatch` error on the
`retrying` state, like any other invalid attempt) so that the adapter's
recovery loop regenerates it. Protocol-neutral components paint under either
catalog. With `injectA2UITool`, the injected tool description and usage guide
are written for the declared protocol as well.

## Custom render validation

The built-in check of a render call is structural: component ids, the `root`
component, child references, bindings and, when a catalog is known, unknown
components and missing required props. It does not check prop values. A
renderer that validates values against its catalog (for example an enum such as
a `Text` `variant`) can still reject a call the middleware reported as
`rendered`, and the model never learns about it.

Pass `validate` to add your own check. The middleware hands it to the toolkit's
`validateA2UIComponents`, which runs it after the built-in checks pass, on every
render call the middleware tracks, in the first run and in every continuation
round. Return nothing (or `null`, or an empty list) to accept the call. Any
other value rejects it: a message, an issue `{ path?, message }`, or a list of
either. Each becomes an error with code `custom_validation_failed`, at the
issue's `path` when it is a non-empty string and at `components` otherwise.
Other keys, such as a renderer error's own `code`, are ignored, so a hook error
never passes for a built-in one. An item without a non-empty string `message`
(for example a renderer error whose message is empty), or a value such as
`false` or `""`, still rejects, with the message
`A2UI validate hook reported an issue without a message`. Return nothing, not
`false` or `""`, when there is nothing to report. A thrown error also rejects
the call, with its message. A rejected
call is handled like any other invalid attempt: its activity shows the failure,
and the model receives
`{ "status": "failed", "code": "a2ui_render_failed", "error": ..., "errors": [...] }`
so it can correct itself. A call rejected when its `components` array closes is
never painted. A call rejected only on the complete arguments (for example on
its `data`) was already painted while it streamed, and the failure then
replaces that surface.

The hook runs when a streamed call's `components` array closes (`data` is
still `undefined` then) and again on the complete arguments. It can be called
more than once for the same call, so keep it free of side effects. A rejection
at the first point stands even if the complete call passes, and the model
receives those errors. The hook must be synchronous: a returned promise, or a
promise in the returned list, rejects the call with
`validate must be synchronous`. Tool results that already carry
`a2ui_operations` are not validated, by the hook or by the built-in checks.

A hook typed as the toolkit's `A2UIValidateHook` (components and data only)
also fits `runA2UIGenerationWithRecovery({ validate })`, so one check can serve
the A2UI tool's recovery loop and the middleware. A check that reads only
`components` gives the same verdict in both. A check that reads `data` can
decide differently at the middleware's paint gate, where `data` is `undefined`:
the middleware can refuse a call the loop accepted, or paint a call the loop
retries.

To check calls against the same catalog code as the renderer, you can process
them with `@a2ui/web_core` on the server (not a dependency of this package):

```ts
import { A2UIMiddleware } from "@ag-ui/a2ui-middleware";
import { MessageProcessor } from "@a2ui/web_core/processing";
import { basicCatalog } from "@a2ui/web_core/v0_9/basic_catalog";

const middleware = new A2UIMiddleware({
  // A catalog id the processor below (and the renderer) registers.
  defaultCatalogId: basicCatalog.id,
  validate: ({ surfaceId, catalogId, protocolVersion, components, data }) => {
    const version = protocolVersion;
    // A new processor per call keeps calls independent of each other.
    return new MessageProcessor([basicCatalog])
      .processMessagesWithErrors([
        { version, createSurface: { surfaceId, catalogId } },
        { version, updateComponents: { surfaceId, components } },
        ...(data === undefined
          ? []
          : [
              {
                version,
                updateDataModel: { surfaceId, path: "/", value: data },
              },
            ]),
      ])
      .map(({ error }) => ({ path: error.path, message: error.message }));
  },
});
```

With this hook (`@a2ui/web_core` 0.15), a `Text` with `variant: "body1"` fails
with path `/components/0/variant` and the message
`Validation failed for component 'Text' (root): variant: Invalid enum value. Expected h1 | h2 | h3 | h4 | h5 | caption | body, received 'body1'`,
and the model's next attempt can fix it. `processMessagesWithErrors` returns
`{ version, error }` envelopes, hence the `.map`: returned as they are, each
envelope is an item without a message and rejects with no reason given.

Two things to keep in step with the renderer:

- Register the same catalogs the renderer registers, under the same ids. The
  `catalogId` passed to the hook is the one the middleware puts on the surface;
  if the processor does not know it, every call fails with `Catalog not found`.
  The middleware's fallback id for v0.9 is not the id `@a2ui/web_core` 0.15
  gives its basic catalog, hence `defaultCatalogId` above.
- `@a2ui/web_core` rejects props a component's schema does not define
  (`Unrecognized key(s) in object`). If your renderer drops unknown props
  instead, strip them from `components` before processing, or the hook rejects
  calls the renderer would draw.

## Final results and painted activities

A tool result carrying `a2ui_operations` is resolved against what is already
painted for each of its surfaces in the same invocation — the middleware's own
streamed paint, or an activity the wrapped adapter emitted itself (the ADK
Express path paints a complete `a2ui-surface` activity before returning the
canonical envelope). A result that repeats the paint is dropped as redundant. A
result that differs is folded onto the retained activity: its `createSurface`
(catalog, version, metadata, `sendDataModel`, theme) stays even when the result
repeats a bare creation, the result's components and data replace the painted
ones, and a `deleteSurface` is applied after them. Each activity therefore replays on its own into a fresh renderer.
The canonical `TOOL_CALL_RESULT` is forwarded unchanged, and surfaces nothing
painted still paint as-is under their own call.
