import type { ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import { A2UI_MIME_TYPE } from "../src/a2ui/protocol";
import { TemplateStore } from "../src/a2ui/template-store";
import { customerTemplate } from "./a2ui/fixtures";

async function read(uri: string): Promise<ReadResourceResult> {
  return {
    contents: [
      { uri, mimeType: A2UI_MIME_TYPE, text: JSON.stringify(customerTemplate) },
    ],
  };
}

describe("TemplateStore", () => {
  it("removes expired entries", async () => {
    const store = new TemplateStore({
      ttlMs: 0,
      maxEntries: 100,
      maxPayloadBytes: 64 * 1024,
    });

    await store.load("server", "a2ui://first", read);
    await store.load("server", "a2ui://second", read);
    await store.load("server", "a2ui://third", read);

    expect(store.size).toBe(1);
  });

  it("keeps entries that have not expired", async () => {
    const store = new TemplateStore({
      ttlMs: 60_000,
      maxEntries: 100,
      maxPayloadBytes: 64 * 1024,
    });

    await store.load("server", "a2ui://first", read);
    await store.load("server", "a2ui://second", read);

    expect(store.size).toBe(2);
  });

  it("evicts the oldest entry once the cap is reached", async () => {
    const reads: string[] = [];
    const counting = (uri: string) => {
      reads.push(uri);
      return read(uri);
    };
    const store = new TemplateStore({
      ttlMs: 60_000,
      maxEntries: 2,
      maxPayloadBytes: 64 * 1024,
    });

    await store.load("server", "a2ui://first", counting);
    await store.load("server", "a2ui://second", counting);
    await store.load("server", "a2ui://third", counting);
    await store.load("server", "a2ui://third", counting);
    await store.load("server", "a2ui://first", counting);

    expect(store.size).toBe(2);
    expect(reads).toEqual([
      "a2ui://first",
      "a2ui://second",
      "a2ui://third",
      "a2ui://first",
    ]);
  });
});
