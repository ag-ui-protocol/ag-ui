/**
 * Real bundle and strict V8 sandbox verification for `@ag-ui/aws-strands/mapping`.
 *
 * Guarantees that the emitted `./mapping` entry point (`dist/mapping.mjs` and
 * `dist/mapping.js`, plus every relative chunk they transitively load) has:
 *   - zero Node.js built-in imports/requires (static or dynamic),
 *   - zero runtime `@strands-agents/sdk` imports/requires,
 *   - zero references to Node-only globals (`Buffer`, `process`), and
 *   - executes end-to-end inside a strict V8 `vm.Context` simulating a
 *     deterministic Temporal workflow sandbox.
 */

import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { EventType } from "@ag-ui/core";

const PKG_ROOT = path.resolve(__dirname, "..", "..");
const SRC_DIR = path.join(PKG_ROOT, "src");
const DIST_DIR = path.join(PKG_ROOT, "dist");

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) =>
    m.startsWith("node:") ? m.slice(5) : `node:${m}`,
  ),
]);

const ALLOWED_EXTERNAL_SPECIFIERS = new Set<string>(["@ag-ui/core"]);

interface ExtractedModuleRefs {
  staticSpecs: string[];
  dynamicSpecs: string[];
  requireSpecs: string[];
  nonLiteralDynamicImports: number;
  nonLiteralRequires: number;
  nodeGlobalIdentifiers: string[];
}

function literalTextOf(expr: ts.Expression): string | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return undefined;
}

function isPropertyNameIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) {
    return true;
  }
  if (ts.isMethodDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isPropertyDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return true;
  }
  if (ts.isExportSpecifier(parent) || ts.isImportSpecifier(parent)) {
    return true;
  }
  return false;
}

function analyzeFile(
  filePath: string,
  options: { skipTypeOnly: boolean },
): ExtractedModuleRefs {
  const code = readFileSync(filePath, "utf8");
  const scriptKind = filePath.endsWith(".ts")
    ? ts.ScriptKind.TS
    : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(
    filePath,
    code,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  const staticSpecs: string[] = [];
  const dynamicSpecs: string[] = [];
  const requireSpecs: string[] = [];
  let nonLiteralDynamicImports = 0;
  let nonLiteralRequires = 0;
  const nodeGlobalIdentifiers = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const isTypeOnlyImport =
        options.skipTypeOnly &&
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly)));
      if (!isTypeOnlyImport && ts.isStringLiteral(node.moduleSpecifier)) {
        staticSpecs.push(node.moduleSpecifier.text);
      }
      return;
    }

    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const isTypeOnlyExport =
        options.skipTypeOnly &&
        (node.isTypeOnly ||
          (node.exportClause !== undefined &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((el) => el.isTypeOnly)));
      if (!isTypeOnlyExport) {
        staticSpecs.push(node.moduleSpecifier.text);
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      // Dynamic `import(...)`
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        const spec = arg ? literalTextOf(arg) : undefined;
        if (spec !== undefined) {
          dynamicSpecs.push(spec);
        } else {
          nonLiteralDynamicImports++;
        }
      }
      // CommonJS `require(...)`
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length >= 1
      ) {
        const spec = literalTextOf(node.arguments[0]!);
        if (spec !== undefined) {
          requireSpecs.push(spec);
        } else {
          nonLiteralRequires++;
        }
      }
    }

    // Track bare references to Node-only globals in emitted JS bundles.
    if (
      !options.skipTypeOnly &&
      ts.isIdentifier(node) &&
      (node.text === "Buffer" || node.text === "process") &&
      !isPropertyNameIdentifier(node)
    ) {
      nodeGlobalIdentifiers.add(node.text);
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return {
    staticSpecs,
    dynamicSpecs,
    requireSpecs,
    nonLiteralDynamicImports,
    nonLiteralRequires,
    nodeGlobalIdentifiers: [...nodeGlobalIdentifiers].sort(),
  };
}

function isNodeBuiltin(spec: string): boolean {
  if (spec.startsWith("node:")) return true;
  if (NODE_BUILTINS.has(spec)) return true;
  const rootPkg = spec.split("/")[0]!;
  return NODE_BUILTINS.has(rootPkg);
}

function walkTransitiveGraph(
  entryPath: string,
  options: {
    skipTypeOnly: boolean;
    resolveRelative: (from: string, spec: string) => string;
  },
) {
  const visited = new Set<string>();
  const queue = [entryPath];
  const externals = new Set<string>();
  const dynamicExternals = new Set<string>();
  const nodeGlobals: Array<{ file: string; globals: string[] }> = [];
  let nonLiteralDynamicImports = 0;
  let nonLiteralRequires = 0;

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);

    const refs = analyzeFile(file, { skipTypeOnly: options.skipTypeOnly });
    nonLiteralDynamicImports += refs.nonLiteralDynamicImports;
    nonLiteralRequires += refs.nonLiteralRequires;
    if (refs.nodeGlobalIdentifiers.length > 0) {
      nodeGlobals.push({
        file: path.relative(PKG_ROOT, file),
        globals: refs.nodeGlobalIdentifiers,
      });
    }

    for (const spec of refs.dynamicSpecs) {
      if (spec.startsWith("./") || spec.startsWith("../")) {
        queue.push(options.resolveRelative(file, spec));
      } else {
        dynamicExternals.add(spec);
        externals.add(spec);
      }
    }
    for (const spec of [...refs.staticSpecs, ...refs.requireSpecs]) {
      if (spec.startsWith("./") || spec.startsWith("../")) {
        queue.push(options.resolveRelative(file, spec));
      } else {
        externals.add(spec);
      }
    }
  }

  return {
    visited: [...visited],
    externals: [...externals].sort(),
    dynamicExternals: [...dynamicExternals].sort(),
    nodeGlobals,
    nonLiteralDynamicImports,
    nonLiteralRequires,
  };
}

function assertSandboxSafeGraph(
  label: string,
  graph: ReturnType<typeof walkTransitiveGraph>,
): void {
  const builtinHits = graph.externals.filter(isNodeBuiltin);
  expect(
    builtinHits,
    `${label} transitively imports Node built-in(s): ${builtinHits.join(", ")}`,
  ).toEqual([]);

  const strandsSdkHits = graph.externals.filter(
    (s) => s === "@strands-agents/sdk" || s.startsWith("@strands-agents/sdk/"),
  );
  expect(
    strandsSdkHits,
    `${label} transitively imports @strands-agents/sdk at runtime: ${strandsSdkHits.join(", ")}`,
  ).toEqual([]);

  const unexpectedExternals = graph.externals.filter(
    (s) => !ALLOWED_EXTERNAL_SPECIFIERS.has(s),
  );
  expect(
    unexpectedExternals,
    `${label} has unexpected external runtime import(s): ${unexpectedExternals.join(", ")}`,
  ).toEqual([]);

  expect(
    graph.dynamicExternals,
    `${label} must not contain dynamic external imports`,
  ).toEqual([]);
  expect(
    graph.nonLiteralDynamicImports,
    `${label} must not contain non-literal dynamic import()`,
  ).toBe(0);
  expect(
    graph.nonLiteralRequires,
    `${label} must not contain non-literal require()`,
  ).toBe(0);
  expect(
    graph.nodeGlobals,
    `${label} must not reference Node-only globals (Buffer, process)`,
  ).toEqual([]);
}

describe("@ag-ui/aws-strands/mapping sandbox safety", () => {
  it("source module graph (src/mapping.ts) has zero Node built-ins and zero runtime @strands-agents/sdk imports", () => {
    const graph = walkTransitiveGraph(path.join(SRC_DIR, "mapping.ts"), {
      skipTypeOnly: true,
      resolveRelative: (from, spec) => {
        const base = path.resolve(path.dirname(from), spec);
        if (existsSync(`${base}.ts`)) return `${base}.ts`;
        if (existsSync(path.join(base, "index.ts"))) {
          return path.join(base, "index.ts");
        }
        return base;
      },
    });

    expect(graph.visited.length).toBeGreaterThan(1);
    assertSandboxSafeGraph("src/mapping.ts", graph);
  });

  it("built ESM bundle (dist/mapping.mjs) and its transitive chunks have zero Node built-ins or @strands-agents/sdk imports", () => {
    const entry = path.join(DIST_DIR, "mapping.mjs");
    expect(
      existsSync(entry),
      "dist/mapping.mjs not found — run `pnpm run build` first",
    ).toBe(true);

    const graph = walkTransitiveGraph(entry, {
      skipTypeOnly: false,
      resolveRelative: (from, spec) => path.resolve(path.dirname(from), spec),
    });

    assertSandboxSafeGraph("dist/mapping.mjs", graph);
  });

  it("built CJS bundle (dist/mapping.js) and its transitive chunks have zero Node built-ins or @strands-agents/sdk imports", () => {
    const entry = path.join(DIST_DIR, "mapping.js");
    expect(
      existsSync(entry),
      "dist/mapping.js not found — run `pnpm run build` first",
    ).toBe(true);

    const graph = walkTransitiveGraph(entry, {
      skipTypeOnly: false,
      resolveRelative: (from, spec) => path.resolve(path.dirname(from), spec),
    });

    assertSandboxSafeGraph("dist/mapping.js", graph);
  });

  it("built CJS bundle executes end-to-end inside a strict V8 vm.Context with zero Node built-ins or Node globals", async () => {
    const entry = path.join(DIST_DIR, "mapping.js");
    expect(
      existsSync(entry),
      "dist/mapping.js not found — run `pnpm run build` first",
    ).toBe(true);

    const hostRequire = createRequire(import.meta.url);
    const aguiCoreCjsPath = hostRequire.resolve("@ag-ui/core");

    // Minimal deterministic V8 isolate: NO process, NO Buffer, NO crypto,
    // NO fetch, NO timers, NO Node built-ins, and any console access throws.
    const sandboxGlobal: Record<string, unknown> = {
      console: new Proxy(
        {},
        {
          get(_target, prop) {
            throw new Error(
              `Sandbox violation: unexpected console.${String(prop)} access`,
            );
          },
        },
      ),
    };
    sandboxGlobal.globalThis = sandboxGlobal;
    const context = vm.createContext(sandboxGlobal);

    const moduleCache = new Map<string, { exports: Record<string, unknown> }>();

    function loadInSandbox(filePath: string): Record<string, unknown> {
      const normalized = path.resolve(filePath);
      const cached = moduleCache.get(normalized);
      if (cached) return cached.exports;

      const mod = { exports: {} as Record<string, unknown> };
      moduleCache.set(normalized, mod);

      const sandboxRequire = (spec: string): unknown => {
        if (spec === "@ag-ui/core") {
          return loadInSandbox(aguiCoreCjsPath);
        }
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const resolved = path.resolve(path.dirname(normalized), spec);
          return loadInSandbox(resolved);
        }
        throw new Error(
          `Sandbox violation: forbidden module import "${spec}" from ${normalized}`,
        );
      };

      const source = readFileSync(normalized, "utf8");
      const wrapped = `(function (exports, require, module) {\n${source}\n})`;
      const fn = vm.runInContext(wrapped, context, {
        filename: normalized,
      }) as (
        exports: Record<string, unknown>,
        require: (spec: string) => unknown,
        module: { exports: Record<string, unknown> },
      ) => void;
      fn(mod.exports, sandboxRequire, mod);
      return mod.exports;
    }

    const mapping = loadInSandbox(entry) as {
      StrandsEventMapper: new (opts: Record<string, unknown>) => {
        start(): Array<Record<string, unknown>>;
        mapEvent(ev: unknown): Array<Record<string, unknown>>;
        finish(opts?: Record<string, unknown>): Array<Record<string, unknown>>;
      };
      mapStrandsStream: (
        stream: AsyncIterable<unknown>,
        opts: Record<string, unknown>,
      ) => AsyncGenerator<Record<string, unknown>, void, void>;
      encodeBase64: (bytes: Uint8Array) => string;
      buildSnapshotMessages: (
        msgs: unknown[],
      ) => Array<Record<string, unknown>>;
    };

    // Confirm Node globals truly do not exist inside the sandbox.
    expect(vm.runInContext("typeof process", context)).toBe("undefined");
    expect(vm.runInContext("typeof Buffer", context)).toBe("undefined");
    expect(vm.runInContext("typeof crypto", context)).toBe("undefined");
    expect(vm.runInContext("typeof fetch", context)).toBe("undefined");

    // Exercise StrandsEventMapper end-to-end inside the strict isolate.
    const mapper = new mapping.StrandsEventMapper({
      threadId: "wf-thread-1",
      runId: "wf-run-1",
      state: { topic: "temporal" },
      messages: [{ id: "", role: "user", content: "hello from workflow" }],
      modelIdentity: { provider: "bedrock", model: "amazon.nova-pro-v1:0" },
    });

    const events = [
      ...mapper.start(),
      ...mapper.mapEvent({
        type: "modelStreamUpdateEvent",
        event: {
          type: "modelContentBlockDeltaEvent",
          delta: {
            type: "reasoningContentDelta",
            redactedContent: new Uint8Array([1, 2, 3]),
          },
        },
      }),
      ...mapper.mapEvent({ type: "modelContentBlockStopEvent" }),
      ...mapper.mapEvent({
        type: "modelStreamUpdateEvent",
        event: {
          type: "modelContentBlockDeltaEvent",
          delta: { type: "textDelta", text: "Hello from Temporal." },
        },
      }),
      ...mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: {
          type: "citationsDelta",
          citations: [{ title: "workflow.md" }],
        },
      }),
      ...mapper.mapEvent({
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: "fetch_doc", toolUseId: "tu-1" },
      }),
      ...mapper.mapEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: '{"id":1}' },
      }),
      ...mapper.mapEvent({ type: "modelContentBlockStopEvent" }),
      ...mapper.mapEvent({
        type: "afterToolCallEvent",
        toolUse: { toolUseId: "tu-1", name: "fetch_doc" },
        result: { content: [{ text: '{"ok":true}' }] },
      }),
      ...mapper.mapEvent({
        type: "modelMetadataEvent",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
      ...mapper.mapEvent({
        type: "agentResultEvent",
        result: { stopReason: "guardrailIntervened" },
      }),
      ...mapper.finish({
        result: {
          stopReason: "interrupt",
          interrupts: [
            {
              id: "int-1",
              name: "ag_ui:tool_call:approve_deploy",
              reason: {
                tool_name: "approve_deploy",
                tool_input: { env: "prod" },
                tool_use_id: "tu-2",
              },
            },
          ],
        },
      }),
    ];

    const types = events.map((e) => e.type);
    expect(types).toContain(EventType.RUN_STARTED);
    expect(types).toContain(EventType.STATE_SNAPSHOT);
    expect(types).toContain(EventType.MESSAGES_SNAPSHOT);
    expect(types).toContain(EventType.REASONING_ENCRYPTED_VALUE);
    expect(types).toContain(EventType.TEXT_MESSAGE_CONTENT);
    expect(types).toContain(EventType.TOOL_CALL_START);
    expect(types).toContain(EventType.TOOL_CALL_ARGS);
    expect(types).toContain(EventType.TOOL_CALL_END);
    expect(types).toContain(EventType.TOOL_CALL_RESULT);
    expect(types).toContain(EventType.RAW);
    expect(types).toContain(EventType.RUN_FINISHED);

    const encrypted = events.find(
      (e) => e.type === EventType.REASONING_ENCRYPTED_VALUE,
    );
    expect(encrypted?.encryptedValue).toBe("AQID");

    const finished = events.find((e) => e.type === EventType.RUN_FINISHED);
    expect(finished?.outcome).toMatchObject({
      type: "interrupt",
      interrupts: [
        {
          id: "int-1",
          reason: "tool_call",
          toolCallId: "tu-2",
        },
      ],
    });
    expect(finished?.usage).toEqual([
      {
        provider: "bedrock",
        model: "amazon.nova-pro-v1:0",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      },
    ]);

    // Also verify mapStrandsStream runs cleanly inside the sandbox.
    async function* sandboxStream() {
      yield {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "ok" },
      };
    }
    const streamed: Array<Record<string, unknown>> = [];
    for await (const ev of mapping.mapStrandsStream(sandboxStream(), {
      threadId: "wf-t",
      runId: "wf-r",
    })) {
      streamed.push(ev);
    }
    expect(streamed[0]?.type).toBe(EventType.RUN_STARTED);
    expect(streamed[streamed.length - 1]?.type).toBe(EventType.RUN_FINISHED);
  });
});
