import jsonpatch from "fast-json-patch";
import type { Operation } from "fast-json-patch";
import { describe, expect, it, vi } from "vitest";
import { MAX_COPY_BYTES, applyPatchWithinCopyBudget, createCopyBudget } from "../json-patch";
import { arraySeed, longStringRootCopies, repeatedCopies } from "./copy-budget-helpers";

const copy = (from: string, path: string) => ({ op: "copy" as const, from, path });
const move = (from: string, path: string) => ({ op: "move" as const, from, path });

/**
 * A patch as the client receives it: parsed JSON, which can break the shape
 * its type promises.
 */
const offTheWire = (json: string): Operation[] => JSON.parse(json);

/**
 * Copies "/a" into a new member of "/c", then "/c" into a new member of "/a",
 * `pairs` times. No operation copies an ancestor of its own path, yet both
 * members grow like Fibonacci numbers: on { a: {}, c: {} }, 14 pairs copy
 * 1,346,267 values, and the 28th copy is the first past the budget.
 */
const alternatingCopies = (pairs: number) =>
  Array.from({ length: pairs }, (_, index) => index + 1).flatMap((k) => [
    copy("/a", `/c/d${k}`),
    copy("/c", `/a/e${k}`),
  ]);

/** "/big" holds 2,000 members: a document that costs something to clone. */
const wideDocument = () => ({
  big: Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`k${index}`, index])),
  arr: [1, 2, 3],
  a: 1,
});

/** `count` members named `prefix` and their number, all holding `value`. */
const membersHolding = (count: number, prefix: string, value: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, value]));

/**
 * Calls `apply` and returns its result with the number of characters
 * JSON.stringify wrote meanwhile. fast-json-patch clones a value with a JSON
 * round trip, so this measures how much a patch cloned.
 */
const serializedWhile = <T>(apply: () => T) => {
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const result = apply();
    const written = stringify.mock.results.reduce(
      (sum, { type, value }) =>
        type === "return" && typeof value === "string" ? sum + value.length : sum,
      0,
    );
    return { result, written };
  } finally {
    stringify.mockRestore();
  }
};

/** What a call gave: its result, or the class, name and message of what it threw. */
const outcomeOf = (call: () => unknown) => {
  try {
    return { returned: call() };
  } catch (error) {
    if (!(error instanceof Error)) {
      return { threw: error };
    }
    return {
      threw: { type: error.constructor.name, name: error.name, message: error.message },
    };
  }
};

describe("applyPatchWithinCopyBudget", () => {
  it("applies a patch with a copy by value and leaves the given document alone", () => {
    const document = { a: { x: 1 } };

    const patched = applyPatchWithinCopyBudget(
      document,
      [copy("/a", "/b"), { op: "replace", path: "/b/x", value: 2 }],
      createCopyBudget(),
    );

    expect(patched).toEqual({ a: { x: 1 }, b: { x: 2 } });
    expect(document).toEqual({ a: { x: 1 } });
  });

  it("lets the copies of a run write 1,000,000 JSON values, and not one more", () => {
    // "/a" holds 1000 values: the array and its 999 numbers.
    const zeros = arraySeed(999).a;
    const budget = createCopyBudget();

    const atBudget = applyPatchWithinCopyBudget(
      arraySeed(999),
      repeatedCopies(1000, "/a", "/b"),
      budget,
    );
    expect(atBudget).toEqual({ a: zeros, b: zeros });

    const oneValueMore = [copy("/a/0", "/c")];
    expect(() => applyPatchWithinCopyBudget(atBudget, oneValueMore, budget)).toThrow("copy budget");
    // A new run has a new budget.
    expect(applyPatchWithinCopyBudget(atBudget, oneValueMore, createCopyBudget())).toEqual({
      a: zeros,
      b: zeros,
      c: 0,
    });
  });

  it("refuses every later copy of the run once one copy is refused", () => {
    // A refused copy is counted up to the whole budget before it is refused.
    // Were the budget left as it was, every further event could make the
    // client count up to 1,000,000 values again.
    const budget = createCopyBudget();
    const tooBig = { ...arraySeed(1_000_000), s: 1 };

    expect(() => applyPatchWithinCopyBudget(tooBig, [copy("/a", "/b")], budget)).toThrow(
      "copy budget",
    );
    expect(() => applyPatchWithinCopyBudget(tooBig, [copy("/s", "/t")], budget)).toThrow(
      "copy budget",
    );
  });

  it("rejects copies of a long string that build a huge document from few values", () => {
    expect(() =>
      applyPatchWithinCopyBudget({}, longStringRootCopies(1000, 18), createCopyBudget()),
    ).toThrow("JSON Patch copy size budget exceeded");
  });

  it("lets the copies of a run write MAX_COPY_BYTES, and not one byte more", () => {
    // A string costs its UTF-8 length + 2.
    const document = { s: "x".repeat(MAX_COPY_BYTES - 2), n: 1 };
    const budget = createCopyBudget();

    const atBudget = applyPatchWithinCopyBudget(document, [copy("/s", "/t")], budget);
    expect(atBudget).toHaveProperty("t", document.s);
    expect(budget.remainingBytes).toBe(0);

    // Even a number (8 bytes) is now past the budget, and nothing is copied.
    expect(() => applyPatchWithinCopyBudget(atBudget, [copy("/n", "/m")], budget)).toThrow(
      "JSON Patch copy size budget exceeded",
    );
    // A new run has a new budget.
    expect(
      applyPatchWithinCopyBudget(atBudget, [copy("/n", "/m")], createCopyBudget()),
    ).toHaveProperty("m", 1);
  });

  it("refuses a single copy one byte past the budget before it copies anything", () => {
    const document = { s: "x".repeat(MAX_COPY_BYTES - 1) };

    const { result, written } = serializedWhile(() =>
      outcomeOf(() => applyPatchWithinCopyBudget(document, [copy("/s", "/t")], createCopyBudget())),
    );

    expect(result).toMatchObject({ threw: { message: "JSON Patch copy size budget exceeded" } });
    // One clone of the document up front; the copy itself cloned nothing.
    expect(written, "characters serialized").toBeLessThan(2 * MAX_COPY_BYTES);
  });

  it("never applies, and so never clones, a copy past the size budget", () => {
    // fast-json-patch clones a copy's source inside applyOperation.
    const applyOperation = vi.spyOn(jsonpatch, "applyOperation");
    try {
      const document = { s: "x".repeat(MAX_COPY_BYTES - 1) };
      expect(() =>
        applyPatchWithinCopyBudget(document, [copy("/s", "/t")], createCopyBudget()),
      ).toThrow("JSON Patch copy size budget exceeded");
      expect(applyOperation).not.toHaveBeenCalled();
      expect(Object.keys(document)).toEqual(["s"]);
    } finally {
      applyOperation.mockRestore();
    }
  });

  it("charges a copy's size before it applies the copy", () => {
    // The copy fits the budget but its path does not resolve: the size was
    // charged before applyOperation ran, so it stays charged.
    const budget = createCopyBudget();

    expect(() =>
      applyPatchWithinCopyBudget({ s: "abc" }, [copy("/s", "/missing/t")], budget),
    ).toThrow(expect.objectContaining({ name: "OPERATION_PATH_UNRESOLVABLE" }));
    expect(budget.remainingBytes).toBe(MAX_COPY_BYTES - 5);
  });

  it("measures a copy as its estimated JSON size", () => {
    // Object 2 + ("k" 1 + 3 + array) = 32. Array 2 + 4 elements + true 4 +
    // null 4 + number 8 + "é" (2 UTF-8 bytes + 2) = 26.
    const document = { a: { k: [true, null, 1, "é"] } };
    const budgetOf = (remainingBytes: number) => ({ ...createCopyBudget(), remainingBytes });

    const exact = budgetOf(32);
    expect(applyPatchWithinCopyBudget(document, [copy("/a", "/b")], exact)).toHaveProperty(
      "b",
      document.a,
    );
    expect(exact.remainingBytes).toBe(0);
    expect(() => applyPatchWithinCopyBudget(document, [copy("/a", "/b")], budgetOf(31))).toThrow(
      "JSON Patch copy size budget exceeded",
    );
  });

  it("refuses every later copy of the run once one copy is refused for its size", () => {
    const budget = createCopyBudget();
    const document = { s: "x".repeat(MAX_COPY_BYTES), n: 1 };

    expect(() => applyPatchWithinCopyBudget(document, [copy("/s", "/t")], budget)).toThrow(
      "JSON Patch copy size budget exceeded",
    );
    expect(budget.remainingBytes).toBe(0);
    // Refused by the spent value limit, which is checked first.
    expect(() => applyPatchWithinCopyBudget(document, [copy("/n", "/m")], budget)).toThrow(
      "copies more than the 0 JSON values left of this run's copy budget",
    );
  });

  it("spends both limits when a copy is refused for its size", () => {
    // Were the value limit left as it was, every later copy of the run would
    // first count the values of its source (up to 1,000,000) before the spent
    // byte limit refused it.
    const budget = createCopyBudget();
    const document = { s: "x".repeat(MAX_COPY_BYTES), big: arraySeed(100_000).a };

    expect(() => applyPatchWithinCopyBudget(document, [copy("/s", "/t")], budget)).toThrow(
      "JSON Patch copy size budget exceeded",
    );
    expect(budget).toEqual({ remaining: 0, remainingBytes: 0 });
    // The later copy is refused before any of its values are counted.
    expect(() => applyPatchWithinCopyBudget(document, [copy("/big", "/x")], budget)).toThrow(
      "copies more than the 0 JSON values left",
    );
  });

  it("spends both limits when a copy is refused for its values", () => {
    const budget = createCopyBudget();
    const tooBig = arraySeed(1_000_000);

    expect(() => applyPatchWithinCopyBudget(tooBig, [copy("/a", "/b")], budget)).toThrow(
      "copy budget",
    );
    expect(budget).toEqual({ remaining: 0, remainingBytes: 0 });
  });

  it("rejects copies that grow the document without copying an ancestor of their path", () => {
    expect(() =>
      applyPatchWithinCopyBudget({ a: {}, c: {} }, alternatingCopies(14), createCopyBudget()),
    ).toThrow("copy budget");
  });

  it.each([
    { op: "copy", operation: copy },
    { op: "move", operation: move },
  ])(
    "fails a $op from a path that does not resolve with fast-json-patch's error",
    ({ operation }) => {
      expect(() =>
        applyPatchWithinCopyBudget(
          { a: 1 },
          [operation("/missing/deeper", "/b")],
          createCopyBudget(),
        ),
      ).toThrow(expect.objectContaining({ name: "OPERATION_FROM_UNRESOLVABLE" }));
    },
  );

  it("refuses a move of the document into one of its own members", () => {
    // RFC 6902 forbids it. fast-json-patch makes it into a document that
    // contains itself, which cannot be cloned, sent or stored.
    expect(() =>
      applyPatchWithinCopyBudget({ a: 1 }, [move("", "/b")], createCopyBudget()),
    ).toThrow("JSON Patch operation 0 moves the document into one of its own members");
  });
});

// fast-json-patch checks the source of a copy or move on a deep clone of the
// whole document, and its move deep-clones the value it replaces. A patch of
// many moves or copies cost their number times the size of the document.
describe("the work of a patch on a large document", () => {
  const document = wideDocument();
  // Every patch starts with one clone of the document; nothing else needs one.
  const underTwoClones = 2 * JSON.stringify(document).length;

  /** Applies `patch` to the document; see serializedWhile. */
  const applyToDocument = (patch: Operation[]) =>
    serializedWhile(() => applyPatchWithinCopyBudget(document, patch, createCopyBudget()));

  it("checks the source of each move and copy without cloning the document", () => {
    const patch = Array.from({ length: 50 }, (_, index) => [
      move("/a", "/b"),
      move("/b", "/a"),
      copy("/a", `/c${index}`),
    ]).flat();

    const { result, written } = applyToDocument(patch);

    expect(result).toEqual({ ...wideDocument(), ...membersHolding(50, "c", 1) });
    expect(written, "characters serialized").toBeLessThan(underTwoClones);
  });

  it("moves onto a member that holds a value without cloning that value", () => {
    // A move of "/big" onto itself replaces "/big" with itself.
    const patch = Array.from({ length: 50 }, () => move("/big", "/big"));

    const { result, written } = applyToDocument(patch);

    expect(result).toEqual(wideDocument());
    expect(written, "characters serialized").toBeLessThan(underTwoClones);
  });

  it("checks a source that names an array's length without building an error", () => {
    // fast-json-patch's check of this source stops at "length", a member of
    // an array that is not an index, with an error that it then ignores and
    // that pretty-prints the document twice. The copy goes on and copies the
    // array's length.
    const patch = Array.from({ length: 50 }, (_, index) => copy("/arr/length", `/n${index}`));

    const { result, written } = applyToDocument(patch);

    expect(result).toEqual({ ...wideDocument(), ...membersHolding(50, "n", 3) });
    expect(written, "characters serialized").toBeLessThan(underTwoClones);
  });
});

// The helper checks and applies moves and copies itself (see
// applyOperationAt in src/json-patch.ts). Each case reaches a different branch
// of fast-json-patch's checks and quirks, which the helper must keep.
describe("applyPatchWithinCopyBudget beside fast-json-patch's applyPatch", () => {
  const cases: { name: string; document: unknown; patch: Operation[] }[] = [
    { name: "a move to a new member", document: { a: 1 }, patch: [move("/a", "/b")] },
    {
      name: "a move onto a member that holds a value",
      document: { a: 1, b: { x: 1 } },
      patch: [move("/a", "/b")],
    },
    {
      name: "a move within an array",
      document: { arr: [1, 2, 3] },
      patch: [move("/arr/0", "/arr/2")],
    },
    {
      name: "a move to the end of an array",
      document: { arr: [1], a: 2 },
      patch: [move("/a", "/arr/-")],
    },
    {
      name: "a move to an index past the end of an array",
      document: { arr: [1], a: 2 },
      patch: [move("/a", "/arr/5")],
    },
    { name: "a move to the root", document: { a: { x: 1 } }, patch: [move("/a", "")] },
    {
      name: "a move to the root from a path that does not resolve",
      document: { a: 1 },
      patch: [move("/missing", "")],
    },
    { name: "a move from below a number", document: { a: 1 }, patch: [move("/a/x", "/b")] },
    {
      name: "a move into a member that does not exist",
      document: { a: 1 },
      patch: [move("/a", "/missing/b")],
    },
    {
      name: "a move from a missing member into a member that does not exist",
      document: { a: 1 },
      patch: [move("/missing", "/also/missing")],
    },
    {
      name: "a move to a member of an array that is not an index",
      document: { arr: [1], a: 2 },
      patch: [move("/a", "/arr/x")],
    },
    {
      name: "a move between escaped keys",
      document: { "a/b": 1, "c~d": 2 },
      patch: [move("/a~1b", "/c~0d")],
    },
    { name: "a move from __proto__", document: { a: 1 }, patch: [move("/__proto__", "/b")] },
    {
      name: "a move into __proto__",
      document: { a: 1 },
      patch: [move("/a", "/__proto__/x")],
    },
    {
      name: "a move from constructor/prototype",
      document: { constructor: { prototype: 1 } },
      patch: [move("/constructor/prototype", "/b")],
    },
    {
      name: "a move from below a member's constructor",
      document: { a: {} },
      patch: [move("/a/constructor/name", "/b")],
    },
    {
      name: "a move from an array's length",
      document: { arr: [1, 2, 3] },
      patch: [move("/arr/length", "/b")],
    },
    { name: "a move from an array's -", document: { arr: [1] }, patch: [move("/arr/-", "/b")] },
    {
      name: "a move from an array index with a leading zero",
      document: { arr: [1, 2] },
      patch: [move("/arr/01", "/b")],
    },
    {
      name: "a move from a pointer without its leading slash",
      document: { a: 1 },
      patch: [move("a", "/b")],
    },
    { name: "a move in a document that is null", document: null, patch: [move("/a", "/b")] },
    {
      name: "a move without from",
      document: { a: 1 },
      patch: offTheWire('[{ "op": "move", "path": "/b" }]'),
    },
    {
      name: "a move whose path does not start with a slash",
      document: { a: 1 },
      patch: [move("/a", "b")],
    },
    {
      name: "a copy into an array",
      document: { arr: [1], a: { x: 1 } },
      patch: [copy("/a", "/arr/0")],
    },
    { name: "a copy of the document into a member", document: { a: 1 }, patch: [copy("", "/c")] },
    {
      name: "a copy from a member that does not exist",
      document: { a: 1 },
      patch: [copy("/missing", "/b")],
    },
    {
      name: "a copy into a member that does not exist",
      document: { a: 1 },
      patch: [copy("/a", "/missing/b")],
    },
    {
      name: "a copy from an array's length",
      document: { arr: [1, 2, 3] },
      patch: [copy("/arr/length", "/n")],
    },
    {
      name: "a copy from a member's constructor",
      document: { a: {} },
      patch: [copy("/a/constructor", "/f")],
    },
    {
      name: "moves and copies in sequence",
      document: { a: { x: [1, 2] } },
      patch: [move("/a", "/b"), copy("/b/x", "/c"), move("/c/0", "/b/x/-"), copy("/b", "/d")],
    },
    { name: "an operation that is not an object", document: { a: 1 }, patch: offTheWire("[null]") },
  ];

  it.each(cases)("gives what applyPatch gives for $name", ({ document, patch }) => {
    const expected = outcomeOf(
      () =>
        jsonpatch.applyPatch(structuredClone(document), structuredClone(patch), true, false)
          .newDocument,
    );

    const actual = outcomeOf(() =>
      applyPatchWithinCopyBudget(
        structuredClone(document),
        structuredClone(patch),
        createCopyBudget(),
      ),
    );

    expect(actual).toStrictEqual(expected);
  });
});
