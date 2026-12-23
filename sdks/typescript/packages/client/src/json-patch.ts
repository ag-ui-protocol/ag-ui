// The default import, as everywhere in this package: fast-json-patch is
// CommonJS, and Node's ESM loader cannot see its named exports (#1577).
import jsonpatch from "fast-json-patch";
import type { CopyOperation, MoveOperation, Operation } from "fast-json-patch";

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

/**
 * How many bytes (16 MiB) the copy operations of one run may write, measured
 * as the estimated size of each copied value serialized as JSON (see
 * {@link copySizeUpTo}). STATE_DELTA and ACTIVITY_DELTA patches share it.
 *
 * The value budget alone counts a string of any length as one value, so a
 * small patch that copies a long string through the root a few times builds a
 * document of hundreds of megabytes in few values. This budget bounds the
 * memory the copies of a run can take, whatever their shape.
 *
 * It starts over exactly when {@link MAX_COPIED_JSON_VALUES_PER_RUN} does:
 * only when the client starts a run.
 */
export const MAX_COPY_BYTES = 16_777_216;

/** What the copy operations of one run may still write; see {@link createCopyBudget}. */
export interface CopyBudget {
  /** JSON values that copy operations may still write in this run. */
  remaining: number;
  /** Bytes, as {@link copySizeUpTo} measures them, that copy operations may still write in this run. */
  remainingBytes: number;
}

/**
 * A full budget, for one run the client starts. Pass the same budget to every
 * {@link applyPatchWithinCopyBudget} call of that run.
 */
export const createCopyBudget = (): CopyBudget => ({
  remaining: MAX_COPIED_JSON_VALUES_PER_RUN,
  remainingBytes: MAX_COPY_BYTES,
});

const isContainer = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/**
 * The UTF-8 length of `text`, or some number past `limit` once it is clear
 * that the length passes `limit`. A UTF-16 code unit is at least one UTF-8
 * byte, so a string with more units than `limit` costs nothing to measure.
 * A lone surrogate counts 3 bytes, as U+FFFD, which replaces it in UTF-8.
 */
const utf8LengthUpTo = (text: string, limit: number) => {
  if (text.length > limit) {
    return text.length;
  }
  let bytes = 0;
  for (let at = 0; at < text.length && bytes <= limit; at++) {
    const code = text.charCodeAt(at);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && at + 1 < text.length) {
      const next = text.charCodeAt(at + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        at += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

/**
 * The estimated size of `root` serialized as JSON: a string costs its UTF-8
 * length + 2, a number 8, true, false and null 4 each, an array 2 + its
 * elements' costs + 1 per element, and an object 2 + (key UTF-8 length + 3 +
 * value cost) per member. A value JSON cannot hold counts as null.
 *
 * The walk stops as soon as the cost passes `limit`, so a value too big for
 * the budget costs no more to measure than the budget itself, and it keeps
 * its own stack, so any depth is safe.
 */
const copySizeUpTo = (root: unknown, limit: number) => {
  let cost = 0;
  const pending: unknown[] = [root];
  while (cost <= limit) {
    if (pending.length === 0) {
      break;
    }
    const value = pending.pop();
    if (typeof value === "string") {
      cost += utf8LengthUpTo(value, limit - cost) + 2;
    } else if (typeof value === "number") {
      cost += 8;
    } else if (Array.isArray(value)) {
      cost += 2 + value.length;
      for (let at = 0; at < value.length && cost <= limit; at++) {
        pending.push(value[at]);
      }
    } else if (isContainer(value)) {
      cost += 2;
      for (const [key, member] of Object.entries(value)) {
        cost += utf8LengthUpTo(key, limit - cost) + 3;
        if (cost > limit) {
          break;
        }
        pending.push(member);
      }
    } else {
      cost += 4;
    }
  }
  return cost;
};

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
const copySource = (working: unknown, operation: CopyOperation) => {
  try {
    const source: unknown = jsonpatch.getValueByPointer(working, operation.from);
    return source;
  } catch {
    return undefined;
  }
};

/** Spends both limits of `budget`, so every later copy of the run is refused. */
const spendCopyBudget = (budget: CopyBudget) => {
  budget.remaining = 0;
  budget.remainingBytes = 0;
};

/**
 * Checks that `operation` fits what is left of `budget`, charges its bytes,
 * and returns the number of values it will copy into `working`, which the
 * caller charges once the copy is made. Throws before anything is copied when
 * it does not fit, and then spends the whole budget, both limits: a refused
 * copy was measured up to the whole of what was left, and without that every
 * later event of the run could make the client measure that far again. With
 * the value limit spent, a later copy is refused before any of its values are
 * counted.
 */
const chargeCopy = (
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
    spendCopyBudget(budget);
    throw new Error(
      `JSON Patch operation ${index} copies more than the ${left} JSON values left of this run's copy budget (${MAX_COPIED_JSON_VALUES_PER_RUN} per run)`,
    );
  }
  const bytes = copySizeUpTo(source, budget.remainingBytes);
  if (bytes > budget.remainingBytes) {
    spendCopyBudget(budget);
    throw new Error("JSON Patch copy size budget exceeded");
  }
  // Charged here, before the copy is built: it stays charged if the copy
  // then fails.
  budget.remainingBytes -= bytes;
  return values;
};

/**
 * fast-json-patch's error for a pointer through `__proto__` or
 * `constructor/prototype`, word for word.
 */
const PROTOTYPE_KEY_ERROR =
  "JSON-Patch: modifying `__proto__` or `constructor/prototype` prop is banned for security reasons, if this was on purpose, please set `banPrototypeModifications` flag false and pass it to this function. More info in fast-json-patch README";

/**
 * Whether fast-json-patch's validator refuses `from` as a path that does not
 * exist. The validator finds out by applying a `_get` of `from` to a deep
 * clone of the whole document. When that walk stops at a member of an array
 * that is not an index, it builds an error that the validator then ignores,
 * and building it pretty-prints the document twice. This walks `from` the same
 * way through the document itself and builds no error, so it costs the length
 * of the path. The clone differs from the document only in values that JSON
 * cannot hold, and only there can the two disagree.
 */
const sourceIsMissing = (document: unknown, from: string) => {
  // The validator ignores a pointer without its leading "/", and "" is the
  // document itself.
  if (!from.startsWith("/")) {
    return false;
  }
  const keys = from.split("/");
  let node = document;
  for (let at = 1; at < keys.length; at++) {
    const key = jsonpatch.unescapePathComponent(keys[at]);
    const isPrototypeKey =
      key === "__proto__" || (key === "prototype" && keys[at - 1] === "constructor");
    if (isPrototypeKey) {
      throw new TypeError(PROTOTYPE_KEY_ERROR);
    }
    // Object() reads a primitive document as `document[key]` does.
    const holder = Object(node);
    // An inherited member, such as `toString`, is not part of the document.
    if (!Object.prototype.hasOwnProperty.call(holder, key)) {
      return true;
    }
    const value: unknown = holder[key];
    if (value === undefined) {
      return true;
    }
    // The walk stops at a member of an array that is not an index with an
    // error the validator ignores.
    const isArrayMemberNotIndex = Array.isArray(node) && !/^\d+$/.test(key);
    if (isArrayMemberNotIndex || at === keys.length - 1) {
      return false;
    }
    if (!isContainer(value)) {
      return true;
    }
    node = value;
  }
  return false;
};

/**
 * A validator for applyOperation that checks a copy or move as
 * fast-json-patch's own does, with {@link sourceIsMissing} for its source.
 * applyOperation calls a validator before it walks `path`, where
 * fast-json-patch's own checks only the operation, and once during the walk,
 * where it also checks the source.
 */
const copyOrMoveValidator = (operation: CopyOperation | MoveOperation) => {
  let checkedOperation = false;
  return (_walked: Operation, index: number, document: unknown) => {
    if (!checkedOperation) {
      checkedOperation = true;
      jsonpatch.validator(operation, index);
      return;
    }
    if (document && sourceIsMissing(document, operation.from)) {
      throw new jsonpatch.JsonPatchError(
        "Cannot perform the operation from a path that does not exist",
        "OPERATION_FROM_UNRESOLVABLE",
        index,
        operation,
        document,
      );
    }
  };
};

/** applyOperation with fast-json-patch's own checks, as applyPatch(…, true) runs it. */
const applyChecked = <T>(working: T, operation: Operation, index: number) =>
  jsonpatch.applyOperation(working, operation, true, true, true, index).newDocument;

/**
 * Applies a move as fast-json-patch's `move` does, less the deep clone it
 * makes of the value the move replaces, only to report it.
 *
 * Throws an Error for a move of the document into one of its own members,
 * which RFC 6902 forbids. fast-json-patch makes that move, and the document
 * then contains itself: it cannot be cloned, sent or stored, and every later
 * patch fails on it.
 */
const applyMove = <T>(working: T, operation: MoveOperation, index: number) => {
  const validate = copyOrMoveValidator(operation);
  if (operation.path === "") {
    // A move to the root makes the source the document and clones nothing.
    return jsonpatch.applyOperation(working, operation, validate, true, true, index).newDocument;
  }
  // applyOperation walks and checks `path` alike for every operation, so a
  // `_get`, which only reads, checks the move without making it. Errors from
  // the walk print the move.
  const pathCheck = {
    op: "_get" as const,
    path: operation.path,
    value: undefined,
    toJSON: () => operation,
  };
  jsonpatch.applyOperation(working, pathCheck, validate, true, true, index);
  if (operation.from === "") {
    throw new Error(
      `JSON Patch operation ${index} moves the document into one of its own members, which RFC 6902 forbids`,
    );
  }
  const { removed } = jsonpatch.applyOperation(working, { op: "remove", path: operation.from });
  jsonpatch.applyOperation(working, { op: "add", path: operation.path, value: removed });
  return working;
};

/**
 * Applies one operation of a patch as applyPatch(document, patch, true) does,
 * less the deep clones fast-json-patch makes for a move or a copy: its
 * validator looks for their source in a clone of the whole document, and its
 * move clones the value it replaces. Over a patch of many moves or copies,
 * those clones cost their number times the size of the document.
 */
const applyOperationAt = <T>(working: T, operation: Operation, index: number) => {
  // An entry off the wire need not be an object; applyOperation rejects it.
  if (!isContainer(operation)) {
    return applyChecked(working, operation, index);
  }
  switch (operation.op) {
    case "copy":
      return jsonpatch.applyOperation(
        working,
        operation,
        copyOrMoveValidator(operation),
        true,
        true,
        index,
      ).newDocument;
    case "move":
      return applyMove(working, operation, index);
    default:
      return applyChecked(working, operation, index);
  }
};

/**
 * Applies `patch` to a copy of `document` as
 * `jsonpatch.applyPatch(document, patch, true, false)` does and returns the
 * result, but charges every copy operation to `budget` first. A copy that
 * would write more JSON values or more bytes than `budget` has left throws
 * before it copies anything. `document` itself is never modified.
 *
 * It makes none of the clones of the whole document that applyPatch makes
 * for each move or copy (see {@link applyOperationAt}), so a patch clones the
 * document once, however many operations it holds. Its results and errors
 * are applyPatch's, but for two cases: it refuses a move of the document into
 * one of its own members, and a pointer to a value JSON cannot hold can
 * resolve here where applyPatch's JSON clone has dropped that value.
 *
 * Throws whatever applyPatch throws for the patch, an Error for a copy past
 * the budget, and an Error for a move of the document into one of its own
 * members. Copies that ran before a failure stay charged.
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
    const copied = isCopyIntoDocument ? chargeCopy(working, operation, index, budget) : 0;
    working = applyOperationAt(working, operation, index);
    budget.remaining -= copied;
  }
  return working;
}
