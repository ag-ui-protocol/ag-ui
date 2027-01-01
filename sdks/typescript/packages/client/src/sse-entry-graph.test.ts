import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const packageRoot = path.resolve(srcRoot, "..");

const IMPORT_FROM = /(?:^|\n)(?:export|import)\s+(type\s+)?(?:[\s\S]*?)\s+from\s+["']([^"']+)["']/g;

function resolveImport(fromFile: string, specifier: string): string | null {
  if (specifier.startsWith("@ag-ui/")) {
    return specifier;
  }
  if (specifier === "rxjs" || specifier.startsWith("rxjs/")) {
    return null;
  }
  if (!specifier.startsWith(".") && !specifier.startsWith("@/")) {
    return specifier.startsWith("@") || !specifier.includes("/") ? null : specifier;
  }

  const base = specifier.startsWith("@/")
    ? path.join(srcRoot, specifier.slice(2))
    : path.resolve(path.dirname(fromFile), specifier);

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Could not resolve ${specifier} from ${fromFile}`);
}

function collectGraph(entryFile: string): { files: string[]; externals: string[] } {
  const files: string[] = [];
  const externals: string[] = [];
  const seen = new Set<string>();
  const queue = [entryFile];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);

    const source = fs.readFileSync(file, "utf8");
    IMPORT_FROM.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_FROM.exec(source))) {
      const isTypeOnly = Boolean(match[1]);
      if (isTypeOnly) continue;
      const resolved = resolveImport(file, match[2]);
      if (!resolved) continue;
      if (resolved.startsWith("/") || resolved.endsWith(".ts") || resolved.endsWith(".tsx")) {
        if (
          !resolved.includes(`${path.sep}__tests__${path.sep}`) &&
          !resolved.endsWith(".test.ts")
        ) {
          queue.push(resolved);
        }
      } else {
        externals.push(resolved);
      }
    }
  }

  return { files, externals };
}

function toPosixPath(filePath: string, sep = path.sep): string {
  return filePath.split(sep).join("/");
}

describe("@ag-ui/client/sse module graph", () => {
  it("normalizes path.relative separators to forward slashes", () => {
    expect(toPosixPath("agent\\http-agent.ts", "\\")).toBe("agent/http-agent.ts");
    expect(toPosixPath("transform\\sse-http.ts", "\\")).toBe("transform/sse-http.ts");
    expect(toPosixPath(path.relative(srcRoot, path.join(srcRoot, "agent", "http-agent.ts")))).toBe(
      "agent/http-agent.ts",
    );
  });

  it("does not import @ag-ui/proto, @ag-ui/encoder, or the protobuf HTTP transform", () => {
    const { files, externals } = collectGraph(path.join(srcRoot, "sse.ts"));
    const relativeFiles = files.map((file) => toPosixPath(path.relative(srcRoot, file)));

    expect(externals).not.toContain("@ag-ui/proto");
    expect(externals).not.toContain("@ag-ui/encoder");
    expect(relativeFiles).not.toContain("transform/proto.ts");
    expect(relativeFiles).not.toContain("transform/http.ts");
    expect(relativeFiles).not.toContain("agent/http.ts");
    expect(relativeFiles).toContain("agent/http-agent.ts");
    expect(relativeFiles).toContain("transform/sse-http.ts");
  });

  it("built sse entry (when present) has no protobuf imports", () => {
    const sseMjs = path.join(packageRoot, "dist", "sse.mjs");
    if (!fs.existsSync(sseMjs)) {
      return;
    }
    const readWithChunks = (entry: string): string => {
      const source = fs.readFileSync(entry, "utf8");
      const dir = path.dirname(entry);
      const chunks = [...source.matchAll(/from\s*["'](\.\/[^"']+)["']/g)].map((match) =>
        path.join(dir, match[1]),
      );
      return [
        source,
        ...chunks
          .filter((file) => fs.existsSync(file))
          .map((file) => fs.readFileSync(file, "utf8")),
      ].join("\n");
    };
    const sseGraph = readWithChunks(sseMjs);
    expect(sseGraph).not.toMatch(/from\s*["']@ag-ui\/proto["']/);
    expect(sseGraph).not.toMatch(/from\s*["']@ag-ui\/encoder["']/);
    expect(sseGraph).not.toMatch(/from\s*["']@bufbuild\/protobuf["']/);
    expect(sseGraph).not.toContain("application/vnd.ag-ui.event+proto");

    const indexMjs = path.join(packageRoot, "dist", "index.mjs");
    if (fs.existsSync(indexMjs)) {
      expect(readWithChunks(indexMjs)).toMatch(/from\s*["']@ag-ui\/proto["']/);
    }
  });
});
