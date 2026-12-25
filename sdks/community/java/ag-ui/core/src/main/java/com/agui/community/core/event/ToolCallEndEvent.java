package com.agui.community.core.event;

import java.util.Map;
import java.util.Objects;

/**
 * Signals the end of a streamed tool call.
 *
 * @param toolCallId the tool call identifier, matching the
 *                   {@link ToolCallStartEvent} (required)
 * @param timestamp  the event creation time in epoch milliseconds, or
 *                   {@code null} (optional)
 * @param rawEvent   the original event this was transformed from, or
 *                   {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record ToolCallEndEvent(String toolCallId, Long timestamp, Object rawEvent,
                               String subagentRunId,
                               Map<String, Object> metadata)
        implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public ToolCallEndEvent(String toolCallId, Long timestamp, Object rawEvent,
                            String subagentRunId) {
        this(toolCallId, timestamp, rawEvent, subagentRunId, null);
    }

    public ToolCallEndEvent {
        Objects.requireNonNull(toolCallId, "toolCallId must not be null");
    }

    /** Creates an event without subagent attribution using the original signature. */
    public ToolCallEndEvent(String toolCallId, Long timestamp, Object rawEvent) {
        this(toolCallId, timestamp, rawEvent, null);
    }

    /**
     * Creates a tool-call-end event from a tool call id.
     *
     * @param toolCallId the tool call identifier
     */
    public ToolCallEndEvent(String toolCallId) {
        this(toolCallId, null, null);
    }

    @Override
    public EventType type() {
        return EventType.TOOL_CALL_END;
    }
}
