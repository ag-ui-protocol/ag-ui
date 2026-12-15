package com.agui.community.core.event;

import java.util.Map;

/**
 * Wraps an original event from an external system, passed through without
 * transformation.
 *
 * @param event     the original external event data (required)
 * @param source    the source system identifier, or {@code null} (optional)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record RawEvent(Object event, String source, Long timestamp, Object rawEvent,
                       String subagentRunId,
                       Map<String, Object> metadata)
        implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public RawEvent(Object event, String source, Long timestamp, Object rawEvent,
                    String subagentRunId) {
        this(event, source, timestamp, rawEvent, subagentRunId, null);
    }

    /** Creates an event without subagent attribution using the original signature. */
    public RawEvent(Object event, String source, Long timestamp, Object rawEvent) {
        this(event, source, timestamp, rawEvent, null);
    }

    /**
     * Creates a raw event from external event data.
     *
     * @param event the original external event data
     */
    public RawEvent(Object event) {
        this(event, null, null, null);
    }

    @Override
    public EventType type() {
        return EventType.RAW;
    }
}
