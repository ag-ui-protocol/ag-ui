export class CodexAdapterError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CodexAdapterError";
  }
}

const errorBrand = Symbol.for("ag-ui.codex.adapter-error");
Object.defineProperty(CodexAdapterError.prototype, errorBrand, { value: true });
export function isCodexAdapterError(
  value: unknown,
): value is CodexAdapterError {
  return (
    value instanceof Error &&
    errorBrand in value &&
    "code" in value &&
    typeof value.code === "string"
  );
}
