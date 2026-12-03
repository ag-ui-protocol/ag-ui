import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import { CodexAgentAdapter as EsmAdapter } from "@ag-ui/codex-sdk";
const { CodexAgentAdapter: CjsAdapter } = createRequire(import.meta.url)(
  "@ag-ui/codex-sdk",
);
const input = (threadId) => ({
  threadId,
  runId: "run",
  messages: [{ id: "u", role: "user", content: "x".repeat(900 * 1024) }],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
});
function collect(agent, request) {
  return new Promise((resolve, reject) => {
    const events = [];
    agent
      .run(request)
      .subscribe({
        next: (event) => events.push(event),
        error: reject,
        complete: () => resolve(events),
      });
  });
}
for (const [format, Adapter] of [
  ["esm", EsmAdapter],
  ["cjs", CjsAdapter],
]) {
  const options = {
    codexOptions: { codexPathOverride: process.env.CODEX_PATH },
  };
  const normal = await collect(new Adapter(options), input(`large-${format}`));
  assert.equal(normal.at(-1).type, "RUN_FINISHED");
  assert(normal.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));
  const agent = new Adapter(options);
  let aborted = false;
  const listener = ({ process: child }) =>
    child.once("spawn", () => {
      if (child.spawnfile.endsWith("/codex-launch"))
        setTimeout(() => {
          aborted = true;
          agent.abortRun();
        }, 0);
    });
  channel("child_process").subscribe(listener);
  try {
    const cancelled = await collect(agent, input(`cancel-${format}`));
    assert(aborted, "The large write was not cancelled after launcher spawn.");
    const terminals = cancelled.filter(
      (event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR",
    );
    assert.equal(terminals.length, 1);
    assert(
      terminals[0].outcome?.type === "cancelled" ||
        terminals[0].code === "CLEANUP_FAILED",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    channel("child_process").unsubscribe(listener);
  }
}
process.stdout.write(
  "Installed ESM/CJS large prompt and startup-cancellation hosts survived.\n",
);
