package com.agui.community.core.event;

import java.util.Map;

/**
 * Carries a complete snapshot of the agent state.
 *
 * @param snapshot  the complete state representation (required)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record StateSnapshotEvent(Object snapshot, Long timestamp, Object rawEvent,
                                 String subagentRunId,
                                 Map<String, Object> metadata)
        implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public StateSnapshotEvent(Object snapshot, Long timestamp, Object rawEvent,
                              String subagentRunId) {
        this(snapshot, timestamp, rawEvent, subagentRunId, null);
    }

    /** Creates an event without subagent attribution using the original signature. */
    public StateSnapshotEvent(Object snapshot, Long timestamp, Object rawEvent) {
        this(snapshot, timestamp, rawEvent, null);
    }

    /**
     * Creates a state-snapshot event from a state representation.
     *
     * @param snapshot the complete state representation
     */
    public StateSnapshotEvent(Object snapshot) {
        this(snapshot, null, null);
    }

    @Override
    public EventType type() {
        return EventType.STATE_SNAPSHOT;
    }
}
