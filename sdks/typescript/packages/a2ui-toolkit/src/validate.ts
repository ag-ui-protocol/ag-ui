/**
 * Semantic validation of A2UI v0.9 component trees (OSS-162).
 *
 * The middleware's streaming path only checks *structural* completeness (array
 * closed, each item has a `component` string). This module adds the *semantic*
 * checks whose failures otherwise blow up at render time in `@a2ui/web_core`
 * ("Component not found", "Catalog not found", unresolved bindings) — turning
 * them into machine-readable errors the recovery loop can feed back to the
 * sub-agent.
 *
 * Used by BOTH the adapter (to decide whether to retry) and the middleware (to
 * decide whether to paint) so the two never disagree on what "valid" means.
 */

/** A single, machine-readable validation failure. */
export interface A2UIValidationError {
  code:
    | "empty_components"
    | "missing_id"
    | "missing_component_type"
    | "duplicate_id"
    | "no_root"
    | "unknown_component"
    | "missing_required_prop"
    | "unresolved_child"
    | "child_cycle"
    | "unresolved_binding"
    | "custom_validation_failed";
  /** A JSON-pointer-ish locator, e.g. `components[2].component`. */
  path: string;
  /** Human/LLM-readable description (fed back to the sub-agent on retry). */
  message: string;
}

export interface ValidateA2UIResult {
  valid: boolean;
  errors: A2UIValidationError[];
}

/**
 * Inline JSON-Schema catalog (mirrors the middleware's `A2UIInlineCatalogSchema`):
 * component name → JSON Schema whose `required` lists mandatory props.
 */
export interface A2UIValidationCatalog {
  components: Record<string, { required?: string[]; properties?: Record<string, unknown>; [k: string]: unknown }>;
}

/**
 * One failure reported by a {@link ValidateA2UIInput.validate} hook. It becomes
 * an error with code `"custom_validation_failed"` (built-in codes are reserved
 * for the built-in checks, so other keys such as a renderer error's own `code`
 * are ignored), at `path` when that is a non-empty string (e.g. a renderer's
 * JSON pointer `/components/1/variant`, kept as is) and at `"components"`
 * otherwise.
 */
export interface A2UIValidationIssue {
  path?: string;
  message: string;
}

/** What a {@link ValidateA2UIInput.validate} hook may return: nothing, `null` or an empty list accepts; any other value rejects. */
export type A2UIValidateHookResult =
  | string
  | A2UIValidationIssue
  | Array<string | A2UIValidationIssue>
  | null
  | undefined
  | void;

/** The component tree passed to a {@link ValidateA2UIInput.validate} hook. */
export interface A2UIValidateHookInput {
  components: Array<Record<string, unknown>>;
  /** The data model; `undefined` where it is not known yet (e.g. the middleware's paint gate). */
  data?: Record<string, unknown>;
}

/** A consumer-supplied check run after the built-in checks pass. */
export type A2UIValidateHook = (input: A2UIValidateHookInput) => A2UIValidateHookResult;

export interface ValidateA2UIInput {
  components: Array<Record<string, unknown>>;
  /** The surface's data model; used to resolve absolute binding paths. */
  data?: Record<string, unknown>;
  /** When omitted, catalog-dependent checks (membership, required props) are skipped. */
  catalog?: A2UIValidationCatalog;
  /**
   * Resolve absolute binding paths against `data`. Default `true`. Set `false`
   * at the streaming component-close boundary, where the component tree has
   * closed but the data model has not streamed yet — resolving bindings there
   * would false-positive (and trigger spurious retries). The adapter re-runs
   * full validation (bindings included) once the complete args arrive.
   */
  validateBindings?: boolean;
  /**
   * Extra check run only when every built-in check passes, e.g. prop values
   * against a renderer's own catalog schemas, which the built-in checks do not
   * cover. Return nothing, `null` or an empty list to accept. Any other value
   * rejects: a message, an {@link A2UIValidationIssue}, or a list of either,
   * each reported with code `custom_validation_failed`. An item without a
   * non-empty string message (`""`, `false`, `{}`, a renderer error with an
   * empty message) still rejects, with `A2UI validate hook reported an issue
   * without a message`. A thrown error rejects with its message, so a renderer
   * that throws on invalid input can be called as is. Must be synchronous: a
   * returned promise (or a promise in the returned list) rejects with
   * `validate must be synchronous`. May be called more than once for the same
   * payload, so keep it free of side effects.
   */
  validate?: A2UIValidateHook;
}

/** Does `path` (absolute, e.g. `/items/0/name`) resolve in `data`? */
function absolutePathResolves(path: string, data: unknown): boolean {
  const segments = path.split("/").filter((s) => s.length > 0);
  let cursor: unknown = data;
  for (const seg of segments) {
    if (cursor == null || typeof cursor !== "object") return false;
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return false;
      cursor = cursor[idx];
    } else {
      if (!(seg in (cursor as Record<string, unknown>))) return false;
      cursor = (cursor as Record<string, unknown>)[seg];
    }
  }
  return true;
}

/** True for a plain (non-array) object. */
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** allOf constraints are cumulative; alternatives (anyOf/oneOf) are not. */
function requiredProperties(schema: Record<string, unknown>): string[] {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === "string") : [];
  const nested = Array.isArray(schema.allOf)
    ? schema.allOf.filter(isObject).flatMap(requiredProperties) : [];
  return [...new Set([...required, ...nested])];
}

/**
 * Validate a flat A2UI v0.9 component array.
 *
 * Structural checks always run. Catalog membership + required-prop checks run
 * only when `catalog` is supplied. Absolute binding paths (`/foo`) are resolved
 * against `data`; relative template paths (`name`) are left alone — they resolve
 * per-item inside a repeated template and flagging them would produce false
 * positives (and spurious retries).
 */
export function validateA2UIComponents(input: ValidateA2UIInput): ValidateA2UIResult {
  const { components, data, catalog } = input;
  const validateBindings = input.validateBindings ?? true;
  const errors: A2UIValidationError[] = [];

  // Fail loud on a non-array / empty payload — there is nothing to render and
  // nothing meaningful to feed back, so the caller must not treat it as a
  // recoverable surface silently.
  if (!Array.isArray(components) || components.length === 0) {
    return {
      valid: false,
      errors: [{ code: "empty_components", path: "components", message: "A2UI components must be a non-empty array" }],
    };
  }

  const ids = new Set<string>();
  const seen = new Set<string>();
  for (const comp of components) {
    const id = isObject(comp) ? comp.id : undefined;
    if (typeof id === "string") {
      if (seen.has(id)) {
        errors.push({ code: "duplicate_id", path: `components[id=${id}]`, message: `Duplicate component id '${id}'` });
      }
      seen.add(id);
      ids.add(id);
    }
  }

  components.forEach((comp, i) => {
    const id = isObject(comp) ? comp.id : undefined;
    const type = isObject(comp) ? comp.component : undefined;

    if (typeof id !== "string" || id.length === 0) {
      errors.push({ code: "missing_id", path: `components[${i}].id`, message: `Component at index ${i} is missing a string 'id'` });
    }
    if (typeof type !== "string" || type.length === 0) {
      errors.push({
        code: "missing_component_type",
        path: `components[${i}].component`,
        message: `Component at index ${i} is missing a string 'component' type`,
      });
    }

    // Catalog membership + required props (only when a catalog is supplied).
    if (catalog && typeof type === "string") {
      const schema = catalog.components[type];
      if (!schema) {
        errors.push({
          code: "unknown_component",
          path: `components[${i}].component`,
          message: `Component type '${type}' is not in the catalog`,
        });
      } else {
        for (const req of requiredProperties(schema)) {
          if (!isObject(comp) || !(req in comp)) {
            errors.push({
              code: "missing_required_prop",
              path: `components[${i}].${req}`,
              message: `Component '${type}' (index ${i}) is missing required prop '${req}'`,
            });
          }
        }
      }
    }

    // Child references must resolve to existing component ids. The implicit
    // `child`/`children` fields are always checked; catalog-marked ref-fields
    // (Modal `trigger`/`content`, Tabs `tabItems[].child`, …) are checked too
    // when a catalog is supplied. A dangling reference in any of them is fed
    // back to the recovery loop. See `collectComponentRefEdges`.
    if (isObject(comp)) {
      const schema = catalog && typeof type === "string" ? catalog.components[type] : undefined;
      collectComponentRefEdges(comp, schema).forEach(({ path: refPath, ref }) => {
        if (!ids.has(ref)) {
          errors.push({
            code: "unresolved_child",
            path: `components[${i}].${refPath}`,
            message: `Child reference '${ref}' does not match any component id`,
          });
        }
      });

      // Absolute binding paths must resolve against the data model (unless
      // deferred — see `validateBindings`).
      if (validateBindings) collectAbsoluteBindingPaths(comp).forEach((p) => {
        if (!absolutePathResolves(p, data ?? {})) {
          errors.push({
            code: "unresolved_binding",
            path: `components[${i}]`,
            message: `Binding path '${p}' does not resolve in the data model`,
          });
        }
      });
    }
  });

  // The child reference tree must be a DAG — a component that (transitively)
  // references itself never terminates at render time. Report each cycle once.
  findChildCycles(components, catalog).forEach((cycle) => {
    errors.push({
      code: "child_cycle",
      path: `components[id=${cycle[0]}]`,
      message: `Child reference cycle detected: ${[...cycle, cycle[0]].join(" -> ")}`,
    });
  });

  if (!components.some((c) => isObject(c) && c.id === "root")) {
    errors.push({ code: "no_root", path: "components", message: "No component has id 'root'" });
  }

  // Structural failures win: the hook only sees a tree the built-in checks accept.
  if (errors.length === 0 && input.validate) {
    // A loop, not push(...list): a very long list would overflow the call stack.
    for (const error of runValidateHook(input.validate, { components, data })) errors.push(error);
  }

  return { valid: errors.length === 0, errors };
}

/** Run a consumer hook, normalising its result (or throw) into validation errors. Fails closed. */
function runValidateHook(validate: A2UIValidateHook, input: A2UIValidateHookInput): A2UIValidationError[] {
  try {
    return readValidateHook(validate, input);
  } catch {
    // A result that throws while it is read (a getter, a revoked Proxy) rejects
    // too: the middleware calls this inside its event stream, where a throw
    // ends the process instead of failing the call.
    return [{ code: "custom_validation_failed", path: "components", message: "A2UI validate hook threw" }];
  }
}

function readValidateHook(validate: A2UIValidateHook, input: A2UIValidateHookInput): A2UIValidationError[] {
  let result: unknown;
  try {
    result = validate(input);
  } catch (error) {
    result = (error instanceof Error ? error.message : String(error)) || "A2UI validate hook threw";
  }
  // Only nothing or an empty list accepts. Every other value, and every list
  // item, is one error, so an issue the hook got wrong still rejects.
  // Array.from (not map) so a sparse array's holes are items too.
  const issues = result == null ? [] : Array.isArray(result) ? result : [result];
  try {
    return readIssues(issues);
  } catch (error) {
    // Array.from reads an element before its callback runs, so a throwing index
    // getter skips the per-item catch and ends the walk; the caller then rejects
    // the whole result. Before that, give every promise in the list, read by
    // index, its handler. The accept/reject decision still follows the iterator.
    for (let i = 0; i < issues.length; i++) {
      try {
        const issue: unknown = issues[i];
        if (isThenable(issue)) Promise.resolve(issue).catch(() => {});
      } catch {
        // An unreadable element holds no promise to handle.
      }
    }
    throw error;
  }
}

function readIssues(issues: unknown[]): A2UIValidationError[] {
  return Array.from(issues, (issue: unknown): A2UIValidationError => {
    try {
      if (isThenable(issue)) {
        // Keep a rejecting async hook (or list item) from surfacing as an unhandled rejection.
        Promise.resolve(issue).catch(() => {});
        issue = "validate must be synchronous";
      }
      const { path, message }: Record<string, unknown> = isObject(issue) ? issue : { message: issue };
      return {
        code: "custom_validation_failed", // built-in codes are reserved for the built-in checks
        path: typeof path === "string" && path ? path : "components",
        message:
          typeof message === "string" && message ? message : "A2UI validate hook reported an issue without a message",
      };
    } catch {
      // An item that throws while it is read rejects alone, so the items after
      // it are still read and a later promise still gets its handler.
      return { code: "custom_validation_failed", path: "components", message: "A2UI validate hook threw" };
    }
  });
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return typeof (v as PromiseLike<unknown> | null)?.then === "function";
}

/**
 * Pull child-id references out of a `child`/`children` value: an array of ids or
 * `{componentId,...}` templates, a single `{componentId,...}` template, or a bare
 * string id (the singular `child` shape Card/Button use).
 */
function collectChildRefs(children: unknown): string[] {
  const refs: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string") refs.push(v);
    else if (isObject(v) && typeof v.componentId === "string") refs.push(v.componentId);
  };
  if (Array.isArray(children)) children.forEach(push);
  else push(children);
  return refs;
}

/** A single child reference and the field-path suffix it was found at (e.g. `children[0]`, `tabItems[1].child`). */
interface RefEdge {
  path: string;
  ref: string;
}

/**
 * Collect every child reference a component makes, paired with its field-path
 * suffix, by deriving ref-fields from the catalog (#1948).
 *
 * The implicit `child` (single) and `children` (list) fields are ALWAYS ref
 * fields, even with no catalog — this preserves the #1944 / catalog-free
 * behaviour. Other fields are refs ONLY when the component's catalog schema
 * marks the property `"format": "componentRef"` (single) or
 * `"componentRefList"` (list). For an array-typed property whose `items` is an
 * object schema, marked sub-properties are honoured per element (this is how
 * Tabs `tabItems[].child` is found — derived, never hard-coded). A property with
 * no marker is treated as data, never a ref — a bare data string and a bare ref
 * string are otherwise indistinguishable, so shape-based detection is unsafe.
 *
 * Path grammar (byte-aligned with the Python/.NET siblings):
 *   single-ref field             → `<field>`
 *   list-ref field (array)       → `<field>[k]`
 *   list-ref field (single tmpl) → `<field>`
 *   nested array-of-object ref   → `<arrayField>[k].<refField>` (and `[j]` if that sub-field is itself a list)
 */
function collectComponentRefEdges(
  comp: Record<string, unknown>,
  schema: { properties?: Record<string, unknown>; [k: string]: unknown } | undefined,
): RefEdge[] {
  const edges: RefEdge[] = [];

  const pushSingle = (field: string, value: unknown) => {
    collectChildRefs(value).forEach((ref) => edges.push({ path: field, ref }));
  };
  const pushList = (field: string, value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach((item, k) => collectChildRefs(item).forEach((ref) => edges.push({ path: `${field}[${k}]`, ref })));
    } else {
      collectChildRefs(value).forEach((ref) => edges.push({ path: field, ref }));
    }
  };

  // Implicit refs — always, regardless of catalog.
  pushSingle("child", comp.child);
  pushList("children", comp.children);

  // Explicit catalog-marked refs.
  const props = schema?.properties;
  if (isObject(props)) {
    for (const [field, propSchema] of Object.entries(props)) {
      if (field === "child" || field === "children" || !isObject(propSchema)) continue;
      const fmt = propSchema.format;
      if (fmt === "componentRef") {
        pushSingle(field, comp[field]);
      } else if (fmt === "componentRefList") {
        pushList(field, comp[field]);
      } else if (propSchema.type === "array" && isObject(propSchema.items)) {
        const itemProps = (propSchema.items as Record<string, unknown>).properties;
        const arrVal = comp[field];
        if (isObject(itemProps) && Array.isArray(arrVal)) {
          arrVal.forEach((item, k) => {
            if (!isObject(item)) return;
            for (const [sub, subSchema] of Object.entries(itemProps)) {
              if (!isObject(subSchema)) continue;
              if (subSchema.format === "componentRef") {
                collectChildRefs(item[sub]).forEach((ref) => edges.push({ path: `${field}[${k}].${sub}`, ref }));
              } else if (subSchema.format === "componentRefList") {
                const subVal = item[sub];
                if (Array.isArray(subVal)) {
                  subVal.forEach((sv, j) => collectChildRefs(sv).forEach((ref) => edges.push({ path: `${field}[${k}].${sub}[${j}]`, ref })));
                } else {
                  collectChildRefs(subVal).forEach((ref) => edges.push({ path: `${field}[${k}].${sub}`, ref }));
                }
              }
            }
          });
        }
      }
    }
  }

  return edges;
}

/** id → ordered child-id references, derived per component via `collectComponentRefEdges`. */
function childAdjacency(components: Array<Record<string, unknown>>, catalog?: A2UIValidationCatalog): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const comp of components) {
    if (isObject(comp) && typeof comp.id === "string") {
      const type = typeof comp.component === "string" ? comp.component : undefined;
      const schema = catalog && type ? catalog.components[type] : undefined;
      adj.set(
        comp.id,
        collectComponentRefEdges(comp, schema).map((e) => e.ref),
      );
    }
  }
  return adj;
}

/**
 * Find unique child-reference cycles (self-references and longer loops) over the
 * child graph via a depth-first search. Each cycle is canonicalised — rotated so
 * the lexicographically smallest id leads — so the same loop reached from
 * different entry points collapses to one finding, and the reported chain stays
 * byte-identical across the sibling toolkits.
 */
function findChildCycles(components: Array<Record<string, unknown>>, catalog?: A2UIValidationCatalog): string[][] {
  const adj = childAdjacency(components, catalog);
  const color = new Map<string, number>(); // absent/0 = unvisited, 1 = on stack, 2 = done
  const cycles = new Map<string, string[]>();

  const canonical = (nodes: string[]): string[] => {
    let m = 0;
    for (let i = 1; i < nodes.length; i++) if (nodes[i] < nodes[m]) m = i;
    return [...nodes.slice(m), ...nodes.slice(0, m)];
  };

  // Iterative DFS (explicit frame stack, not call recursion): the validator runs
  // on untrusted model output, so a pathologically deep child chain must not
  // overflow the native call stack. `path` mirrors the on-stack (gray) nodes in
  // entry order, so `path.indexOf(v)` recovers the cycle slice on a back edge.
  for (const root of adj.keys()) {
    if ((color.get(root) ?? 0) !== 0) continue;
    const frames: Array<{ node: string; i: number }> = [{ node: root, i: 0 }];
    const path: string[] = [root];
    color.set(root, 1);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      const neighbors = adj.get(frame.node) ?? [];
      if (frame.i >= neighbors.length) {
        color.set(frame.node, 2);
        frames.pop();
        path.pop();
        continue;
      }
      const v = neighbors[frame.i++];
      const c = color.get(v) ?? 0;
      if (c === 0) {
        color.set(v, 1);
        path.push(v);
        frames.push({ node: v, i: 0 });
      } else if (c === 1) {
        const cyc = canonical(path.slice(path.indexOf(v)));
        const key = cyc.join(" ");
        if (!cycles.has(key)) cycles.set(key, cyc);
      }
    }
  }
  return [...cycles.values()];
}

/** Recursively collect absolute (`/…`) binding paths from a component's props. */
function collectAbsoluteBindingPaths(node: unknown, acc: string[] = []): string[] {
  if (Array.isArray(node)) {
    node.forEach((v) => collectAbsoluteBindingPaths(v, acc));
  } else if (isObject(node)) {
    if (typeof node.path === "string" && node.path.startsWith("/")) acc.push(node.path);
    for (const [k, v] of Object.entries(node)) {
      if (k === "path") continue;
      collectAbsoluteBindingPaths(v, acc);
    }
  }
  return acc;
}
