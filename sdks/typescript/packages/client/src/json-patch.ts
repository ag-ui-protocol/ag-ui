// The default import, as everywhere in this package: fast-json-patch is
// CommonJS, and Node's ESM loader cannot see its named exports (#1577).
import jsonpatch from "fast-json-patch";
import type { CopyOperation, Operation } from "fast-json-patch";

/**
 * How many JSON values (objects, arrays and primitives alike) the copy
 * operations of one run may write, STATE_DELTA and ACTIVITY_DELTA patches
 * together.
 *
 * A copy deep-clones its source, so a copy of the document into one of its
 * own members doubles it: about 30 such copies, some 1 KB of patch, build
 * billions of values and exhaust the memory of a browser tab or a Node
 * server. No other operation can grow the document past the patch itself:
 * add, replace and test take their value from the patch, and move relocates a
 * value the document already holds.
 *
 * The budget starts over only when the client starts a run, never on an event
 * from the server, which can send RUN_STARTED as often as it likes.
 */
export const MAX_COPIED_JSON_VALUES_PER_RUN = 1_000_000;

/** What the copy operations of one run may still write; see {@link createCopyBudget}. */
export interface CopyBudget {
  /** JSON values that copy operations may still write in this run. */
  remaining: number;
}

/**
 * A full budget, for one run the client starts. Pass the same budget to every
 * {@link applyPatchWithinCopyBudget} call of that run.
 */
export const createCopyBudget = () => ({ remaining: MAX_COPIED_JSON_VALUES_PER_RUN });

const isContainer = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/**
 * The number of JSON values in `root`, itself included. The walk stops as
 * soon as the count passes `limit`, so a value too big for the budget costs no
 * more to measure than the budget itself, and it keeps its own stack, so any
 * depth is safe.
 */
const countJsonValuesUpTo = (root: unknown, limit: number) => {
  let count = 1;
  const containers: object[] = isContainer(root) ? [root] : [];
  while (count <= limit) {
    const container = containers.pop();
    if (container === undefined) {
      break;
    }
    const children = Array.isArray(container) ? container : Object.values(container);
    for (const child of children) {
      count += 1;
      if (count > limit) {
        break;
      }
      if (isContainer(child)) {
        containers.push(child);
      }
    }
  }
  return count;
};

/**
 * The source of a copy, or undefined when `from` does not resolve. It is read
 * before applyOperation checks the operation, so a `from` that is missing or
 * malformed is not counted here: applyOperation then rejects the operation
 * with the error it always has.
 */
const copySource = (working: unknown, operation: CopyOperation): unknown => {
  try {
    return jsonpatch.getValueByPointer(working, operation.from);
  } catch {
    return undefined;
  }
};

/**
 * The number of values `operation` will copy into `working`, after checking
 * that it fits what is left of `budget`. Throws before anything is copied when
 * it does not, and then spends the rest of the budget: a refused copy was
 * counted up to the whole of what was left, and without that every later
 * event of the run could make the client count that far again.
 */
const valuesToCopy = (
  working: unknown,
  operation: CopyOperation,
  index: number,
  budget: CopyBudget,
) => {
  const source = copySource(working, operation);
  if (source === undefined) {
    return 0;
  }
  const values = countJsonValuesUpTo(source, budget.remaining);
  if (values > budget.remaining) {
    const left = budget.remaining;
    budget.remaining = 0;
    throw new Error(
      `JSON Patch operation ${index} copies more than the ${left} JSON values left of this run's copy budget (${MAX_COPIED_JSON_VALUES_PER_RUN} per run)`,
    );
  }
  return values;
};

/**
 * Applies `patch` to a copy of `document` exactly as
 * `jsonpatch.applyPatch(document, patch, true, false)` does and returns the
 * result, but charges every copy operation to `budget` first. A copy that
 * would write more JSON values than `budget` has left throws before it copies
 * anything. `document` itself is never modified.
 *
 * Throws whatever applyPatch throws for the patch, and an Error for a copy
 * past the budget. Copies that ran before a failure stay charged.
 */
export function applyPatchWithinCopyBudget<T>(
  document: T,
  patch: ReadonlyArray<Operation>,
  budget: CopyBudget,
) {
  if (!Array.isArray(patch)) {
    throw new jsonpatch.JsonPatchError("Patch sequence must be an array", "SEQUENCE_NOT_AN_ARRAY");
  }
  let working: T = jsonpatch.deepClone(document);
  for (let index = 0; index < patch.length; index++) {
    // Typed again because the Array.isArray check above leaves `patch`'s
    // elements typed `any`.
    const operation: Operation = patch[index];
    // An entry off the wire need not be an object; applyOperation rejects it.
    // A copy to the root ("") makes its source the document without cloning
    // it, so it writes nothing new.
    const isCopyIntoDocument =
      isContainer(operation) && operation.op === "copy" && operation.path !== "";
    const copied = isCopyIntoDocument ? valuesToCopy(working, operation, index, budget) : 0;
    working = jsonpatch.applyOperation(working, operation, true, true, true, index).newDocument;
    budget.remaining -= copied;
  }
  return working;
}
