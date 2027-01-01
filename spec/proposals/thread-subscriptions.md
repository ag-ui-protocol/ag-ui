# Watching a thread across independent runs

**Proposal for discussion** · [Concurrent runs](https://github.com/ag-ui-protocol/ag-ui/discussions/1522) · [Stream resumption](https://github.com/ag-ui-protocol/ag-ui/issues/2105)

A reader opens a shared notebook while a translation is streaming. Another
reader starts a citation check in the same thread. The check fails. The
translation keeps coming. Both readers leave the notebook open. An hour
later, a scheduled job posts a summary.

How does a client see all three runs without starting any of them? In
particular, how does it see the citation check if that run starts **and
finishes** between loading history and opening a live connection?

## What already works

- A [run response](../../docs/spec/1.0/basic/transports/http-sse.mdx) can
  replay earlier runs in sequence. A second top-level start while the first
  run is active [fails conformance](../1.0/conformance/streams/nested-run-started-fatal.json).
- [Subagents](../../docs/spec/1.0/events/subagents.mdx) can stream in parallel
  under one parent. Here each request has its own initiator and outcome.
  Closing the notebook has no bearing on any of them.
- The TypeScript client's [`connectAgent()`](../../sdks/typescript/packages/client/src/agent/agent.ts)
  already lets an integration read without starting work. [#2837](https://github.com/ag-ui-protocol/ag-ui/pull/2837)
  proposes restoring history over HTTP. A history response alone cannot
  discover the next run.
- [Resuming a stream](https://github.com/ag-ui-protocol/ag-ui/issues/2105)
  helps once the client knows which stream to follow. A cursor for the
  translation alone cannot tell the reader that a citation check happened.

## A read-only subscription

Consider an optional operation scoped to one `threadId`. It gives a reader
a consistent starting point and follows changes until the reader detaches.
Observing a tool call never executes it, and observing an interrupt never
answers it.

A sketch of the operation, independent of the transport, could look like this.

| Request | First delivery | Then |
| --- | --- | --- |
| `watch(threadId)` | A position, the active runs there and enough context to replay each prefix | Changes strictly after that position |
| `watch(threadId, after)` | Changes strictly after the saved position, or an explicit request to refresh if it has expired | Continue following the same thread |

The initial position also anchors any history the reader loads separately.
A history endpoint and a feed with unrelated positions would leave the
original race intact. A reader may attach while the thread is idle.

Keep the existing event types and ordering rules. One possible transport
carries a sequence of records, each with a thread cursor, a run ID and one
unmodified AG-UI event. The subscription supplies the thread ID. Route by
run ID **before** processing the event, including before expanding chunks.
Each run gets its own ordered input to the
[processing pipeline](../../docs/spec/1.0/basic/processing.mdx).
Check that IDs on boundary events agree with the route. This also routes
events such as `RUN_ERROR` that carry no run ID of their own. A subscription
failure belongs to the outer transport. It cannot be reported as an error
on an arbitrary run.

These records would need separate negotiation. Sending the wrapper as
`data` on today's HTTP + SSE binding would break clients expecting an
event. The same model could use a discovery feed and separate run readers.

## A small trace

The reader joins at `p3`. The translation has produced “Bon”. Its opening
events let a fresh verifier and renderer catch up. The citation check at
`p4` and `p5` has already ended by the time the reader asks for changes
after `p3`. The final two records arrive after an idle period.

```json
{
  "threadId": "notebook",
  "at": "p3",
  "active": [
    {
      "runId": "translate",
      "events": [
        {"type":"RUN_STARTED","threadId":"notebook","runId":"translate","protocolVersion":"1.0"},
        {"type":"TEXT_MESSAGE_START","messageId":"greeting","role":"assistant"},
        {"type":"TEXT_MESSAGE_CONTENT","messageId":"greeting","delta":"Bon"}
      ]
    }
  ],
  "changes": [
    {"cursor":"p4","runId":"check","event":{"type":"RUN_STARTED","threadId":"notebook","runId":"check","protocolVersion":"1.0"}},
    {"cursor":"p5","runId":"check","event":{"type":"RUN_ERROR","message":"Citation unavailable"}},
    {"cursor":"p6","runId":"translate","event":{"type":"TEXT_MESSAGE_CONTENT","messageId":"greeting","delta":"jour"}},
    {"cursor":"p7","runId":"translate","event":{"type":"TEXT_MESSAGE_END","messageId":"greeting"}},
    {"cursor":"p8","runId":"translate","event":{"type":"RUN_FINISHED","threadId":"notebook","runId":"translate"}},
    {"cursor":"p9","runId":"summarize","event":{"type":"RUN_STARTED","threadId":"notebook","runId":"summarize","protocolVersion":"1.0"}},
    {"cursor":"p10","runId":"summarize","event":{"type":"RUN_FINISHED","threadId":"notebook","runId":"summarize"}}
  ]
}
```

This is a test vector. Only the inner events use the AG-UI schema. To
check it, feed each active prefix and its subsequent events to the same
verifier. Open a fresh verifier for each newly observed run. The three
streams pass independently. Flattening them into one stream fails at `p4`.

## What a reader can rely on

1. **No gap at attachment.** History and the set of active runs describe
   one position. Following from that position delivers everything visible
   after it, including runs that have since ended. A server could retain a
   log or buffer arrivals while taking the snapshot. In the trace there is
   no earlier history. Build the live translation from its prefix once,
   even if a history view already shows its partial text.
2. **A cursor belongs to the reader's view.** Treat it as opaque. Save it
   together with the state needed to continue all open streams. A reader
   that kept that state through `p6` resumes strictly after `p6` and sees
   “Bonjour” once. A fresh reader cannot start with `TEXT_MESSAGE_END`.
   If the state is lost or the cursor expires, obtain a fresh starting
   point and rebuild. Recheck access on every attach. A cursor grants no
   access by itself.
3. **Run boundaries stay local.** The failure at `p5` leaves the translation
   open. Finishing at `p8` leaves the subscription open. A broken connection
   leaves the reader behind and says nothing about the runs' outcomes.
   Detaching releases the reader's resources without cancelling execution.

The trace uses disjoint messages. A verifier tracks ordering, but it cannot
resolve competing edits. [`MESSAGES_SNAPSHOT`](../../docs/spec/1.0/events/state.mdx)
has conversation-wide reconciliation rules. A partial list of active runs
cannot stand in for it. To observe a state patch, supply the corresponding
run's authorized state baseline or an earlier state snapshot. Replaying
events does not require exposing the original caller's private input.
A reader can keep separate run views and refresh authoritative thread
history when they disagree. This proposal leaves conflict resolution and
the storage of history to the application.

## Questions for implementers

- Would a gap-free feed of run IDs plus a way to read each run suffice?
  It would have to retain completed runs long enough to follow a short run
  like `check`. Inline events avoid that second lookup.
- Can a thread cursor stay opaque across both designs, leaving per-run
  replay and checkpoint formats to the [transport discussion](https://github.com/ag-ui-protocol/ag-ui/discussions/2161)?
