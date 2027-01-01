package com.agui.community.core.event;

import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Carries an incremental update to the agent state as a sequence of JSON Patch
 * (RFC 6902) operations.
 *
 * @param delta     the JSON Patch operations to apply; never {@code null}
 *                  (required, copied to an unmodifiable list)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record StateDeltaEvent(List<JsonPatchOperation> delta, Long timestamp, Object rawEvent,
                              String subagentRunId,
                              Map<String, Object> metadata)
        implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public StateDeltaEvent(List<JsonPatchOperation> delta, Long timestamp, Object rawEvent,
                           String subagentRunId) {
        this(delta, timestamp, rawEvent, subagentRunId, null);
    }

    public StateDeltaEvent {
        Objects.requireNonNull(delta, "delta must not be null");
        delta = List.copyOf(delta);
    }

    /** Creates an event without subagent attribution using the original signature. */
    public StateDeltaEvent(List<JsonPatchOperation> delta, Long timestamp, Object rawEvent) {
        this(delta, timestamp, rawEvent, null);
    }

    /**
     * Creates a state-delta event from a list of patch operations.
     *
     * @param delta the JSON Patch operations to apply
     */
    public StateDeltaEvent(List<JsonPatchOperation> delta) {
        this(delta, null, null);
    }

    @Override
    public EventType type() {
        return EventType.STATE_DELTA;
    }
}
