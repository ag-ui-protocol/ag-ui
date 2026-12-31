/**
 * Helpers for the copy budget tests (see src/json-patch.ts). A JSON Patch copy
 * deep-clones its source, so a copy of the document into one of its own
 * members doubles it. Copy operations may write 1,000,000 JSON values per run.
 */
import { type MockInstance, afterEach, beforeEach, vi } from "vitest";

/**
 * `count` copies of the whole document ("" names the root) into the new
 * members /c1, /c2, …: each one doubles the document. On { a: 1 } (2 values),
 * 20 copies build 2,097,152 values from a 783-byte STATE_DELTA; the 19th is
 * the first past the budget.
 */
export const rootCopies = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    op: "copy" as const,
    from: "",
    path: `/c${index + 1}`,
  }));

/**
 * `count` copies of `from` over `path`. The document stays the same size, but
 * every copy counts against the budget.
 */
export const repeatedCopies = (count: number, from: string, path: string) =>
  Array.from({ length: count }, () => ({ op: "copy" as const, from, path }));

/**
 * The advisory's size exploit: add a string of `length` characters at "/s",
 * then make `copies` copies of the whole document. Each copy doubles the
 * document, yet the document holds few JSON values. With a 1,000-character
 * string and 18 copies, a patch of about 1.7 KB builds a document of 262,144
 * strings (some 262 MB) in about 524,288 values, well within the
 * 1,000,000-value budget.
 */
export const longStringRootCopies = (length: number, copies: number) => [
  { op: "add" as const, path: "/s", value: "x".repeat(length) },
  ...rootCopies(copies),
];

/** { a: [0, 0, …] } with `count` zeros: "/a" holds `count + 1` JSON values. */
export const arraySeed = (count: number) => ({ a: new Array<number>(count).fill(0) });

/**
 * Silences console.warn in each test of the calling file and returns a reader
 * for what was warned. A rejected patch is warned about with the whole state,
 * which has no place in the test output; the text says why it failed.
 *
 * The compaction and legacy bridge warnings gate on
 * SUPPRESS_TRANSFORMATION_WARNINGS, so the flag is off during each test,
 * whatever the surrounding environment sets.
 */
export const captureWarnings = () => {
  let warn: MockInstance<typeof console.warn> | undefined;
  let priorSuppress: string | undefined;
  beforeEach(() => {
    priorSuppress = process.env.SUPPRESS_TRANSFORMATION_WARNINGS;
    delete process.env.SUPPRESS_TRANSFORMATION_WARNINGS;
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn?.mockRestore();
    if (priorSuppress === undefined) {
      delete process.env.SUPPRESS_TRANSFORMATION_WARNINGS;
    } else {
      process.env.SUPPRESS_TRANSFORMATION_WARNINGS = priorSuppress;
    }
  });
  return () => (warn?.mock.calls ?? []).map((args) => args.map(String).join(" ")).join("\n");
};
