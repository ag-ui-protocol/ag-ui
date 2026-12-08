import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSessionStore, leaseFor } from "../sessions";
import { fingerprint } from "../validation";
import type { SessionRecord } from "../types";

const directories: string[] = [];
const fixture = (): SessionRecord => ({
  sessionId: "sesn-test", configurationFingerprint: "configuration",
  revision: 0, messages: [], state: {}, seenEventIds: [],
  messageLedger: {}, pendingActions: {}, active: false, childThreads: {},
});
const directory = async () => {
  const value = await mkdtemp(join(tmpdir(), "agui-byteplus-store-"));
  directories.push(value);
  return value;
};
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("durable session recovery", () => {
  it("round-trips records and rejects overlapping leases from two handles to the same directory", async () => {
    const path = await directory();
    const first = new FileSessionStore(path);
    const second = new FileSessionStore(path);
    await first.set("thread", fixture());
    expect(await second.get("thread")).toEqual(fixture());
    await leaseFor(first)("thread", async () => {
      await expect(leaseFor(second)("thread", async () => undefined)).rejects.toMatchObject({ code: "SESSION_BUSY" });
    });
    await expect(leaseFor(second)("thread", async () => "released")).resolves.toBe("released");
  });

  it("rejects an oversized write without replacing the last readable record", async () => {
    const path = await directory();
    const store = new FileSessionStore(path);
    await store.set("thread", fixture());
    await expect(store.set("thread", { ...fixture(), state: "x".repeat(32 * 1024 * 1024) }))
      .rejects.toMatchObject({ code: "SESSION_STORE_LIMIT" });
    expect(await store.get("thread")).toEqual(fixture());
  });

  it("round-trips retryable unattempted and ambiguous legacy creation records", async () => {
    const store = new FileSessionStore(await directory());
    for (const creationAttempted of [false, true, undefined]) {
      const record = { ...fixture(), sessionId: "", creationPending: true, creationAttempted };
      await store.set("thread", record);
      expect(await store.get("thread")).toMatchObject({
        sessionId: "", creationPending: true,
        ...(creationAttempted === undefined ? {} : { creationAttempted }),
      });
    }
  });

  it("rejects malformed restored ledgers, actions and checkpoints instead of creating a new binding", async () => {
    const path = await directory();
    const store = new FileSessionStore(path);
    await store.set("thread", fixture());
    const filename = join(path, `${fingerprint("thread")}.json`);
    const original = JSON.parse(await readFile(filename, "utf8"));
    for (const override of [
      { revision: -1 },
      { state: undefined },
      { seenEventIds: [42] },
      { recoveryCheckpoint: "not-a-timestamp" },
      { creationAttempted: "false" },
      { messageLedger: { message: { fingerprint: "abc", event: { type: "user.message", id: "event" }, status: "unknown" } } },
      { pendingActions: { call: { id: "other", kind: "frontend", name: "render", input: {}, delivered: "true" } } },
    ]) {
      await writeFile(filename, JSON.stringify({ ...original, ...override }));
      await expect(store.get("thread")).rejects.toMatchObject({ code: "INVALID_SESSION_RECORD" });
    }
  });
});
