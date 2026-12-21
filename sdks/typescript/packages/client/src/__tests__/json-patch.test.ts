import { describe, expect, it } from "vitest";
import { applyPatchWithinCopyBudget, createCopyBudget } from "../json-patch";
import { arraySeed, repeatedCopies } from "./copy-budget-helpers";

/**
 * Copies "/a" into a new member of "/c", then "/c" into a new member of "/a",
 * `pairs` times. No operation copies an ancestor of its own path, yet both
 * members grow like Fibonacci numbers: on { a: {}, c: {} }, 14 pairs copy
 * 1,346,267 values, and the 28th copy is the first past the budget.
 */
const alternatingCopies = (pairs: number) =>
  Array.from({ length: pairs }, (_, index) => index + 1).flatMap((k) => [
    { op: "copy" as const, from: "/a", path: `/c/d${k}` },
    { op: "copy" as const, from: "/c", path: `/a/e${k}` },
  ]);

describe("applyPatchWithinCopyBudget", () => {
  it("applies a patch with a copy by value and leaves the given document alone", () => {
    const document = { a: { x: 1 } };

    const patched = applyPatchWithinCopyBudget(
      document,
      [
        { op: "copy", from: "/a", path: "/b" },
        { op: "replace", path: "/b/x", value: 2 },
      ],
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

    const oneValueMore = [{ op: "copy" as const, from: "/a/0", path: "/c" }];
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

    expect(() =>
      applyPatchWithinCopyBudget(tooBig, [{ op: "copy", from: "/a", path: "/b" }], budget),
    ).toThrow("copy budget");
    expect(() =>
      applyPatchWithinCopyBudget(tooBig, [{ op: "copy", from: "/s", path: "/t" }], budget),
    ).toThrow("copy budget");
  });

  it("rejects copies that grow the document without copying an ancestor of their path", () => {
    expect(() =>
      applyPatchWithinCopyBudget({ a: {}, c: {} }, alternatingCopies(14), createCopyBudget()),
    ).toThrow("copy budget");
  });

  it("fails a copy from a path that does not resolve with fast-json-patch's error", () => {
    expect(() =>
      applyPatchWithinCopyBudget(
        { a: 1 },
        [{ op: "copy", from: "/missing/deeper", path: "/b" }],
        createCopyBudget(),
      ),
    ).toThrow(expect.objectContaining({ name: "OPERATION_FROM_UNRESOLVABLE" }));
  });
});
