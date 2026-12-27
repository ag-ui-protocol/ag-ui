import type { ManagedAgentsTransport, NativeEvent, SessionRecord } from "./types";
import { AdapterError } from "./validation";

/** Called ONLY after the replacement SSE connection has reached ': ready'. */
export async function recoverHistory(
  transport: ManagedAgentsTransport,
  record: SessionRecord,
  signal: AbortSignal,
  consume: (event: NativeEvent) => Promise<unknown>,
  maxEvents = 20_000,
) {
  let page: string | undefined;
  let count = 0;
  let checkpoint = record.recoveryCheckpoint;
  const pages = new Set<string>();
  do {
    const result = await transport.listEvents(record.sessionId, {
      signal, page, createdAtGte: record.recoveryCheckpoint,
    });
    for (const event of result.data) {
      if (++count > maxEvents) throw new AdapterError("HISTORY_LIMIT");
      await consume(event);
      // processed_at is NOT a substitute for created_at's filter boundary.
      if (event.created_at && Number.isFinite(Date.parse(event.created_at)) &&
          (!checkpoint || Date.parse(event.created_at) > Date.parse(checkpoint))) {
        checkpoint = event.created_at;
      }
    }
    page = result.next_page;
    if (page && pages.has(page)) throw new AdapterError("HISTORY_PAGINATION_CYCLE");
    if (page) pages.add(page);
  } while (page);
  record.recoveryCheckpoint = checkpoint;
}

/** Child replies are backfilled separately; native session history does not expand them. */
export async function recoverChildren(
  transport: ManagedAgentsTransport,
  record: SessionRecord,
  signal: AbortSignal,
  consume: (event: NativeEvent) => Promise<unknown>,
  maxEvents = 20_000,
) {
  let count = 0;
  for (const threadId of Object.keys(record.childThreads)) {
    let page: string | undefined;
    const pages = new Set<string>();
    do {
      const result = await transport.listEvents(record.sessionId, { signal, page, threadId });
      for (const event of result.data) {
        if (++count > maxEvents) throw new AdapterError("CHILD_HISTORY_LIMIT");
        await consume({ ...event, session_thread_id: threadId });
      }
      page = result.next_page;
      if (page && pages.has(page)) throw new AdapterError("HISTORY_PAGINATION_CYCLE");
      if (page) pages.add(page);
    } while (page);
  }
}
