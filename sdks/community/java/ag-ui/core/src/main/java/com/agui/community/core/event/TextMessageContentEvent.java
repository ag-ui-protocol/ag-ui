package com.agui.community.core.event;

import java.util.Map;
import java.util.Objects;

/**
 * Carries a chunk of streamed text message content.
 *
 * @param messageId the message identifier, matching the
 *                  {@link TextMessageStartEvent} (required)
 * @param delta     a chunk of text (required)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record TextMessageContentEvent(String messageId, String delta, Long timestamp, Object rawEvent,
                                      String subagentRunId,
                                      Map<String, Object> metadata)
        implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public TextMessageContentEvent(String messageId, String delta, Long timestamp, Object rawEvent,
                                   String subagentRunId) {
        this(messageId, delta, timestamp, rawEvent, subagentRunId, null);
    }

    public TextMessageContentEvent {
        Objects.requireNonNull(messageId, "messageId must not be null");
        Objects.requireNonNull(delta, "delta must not be null");
    }

    /** Creates an event without subagent attribution using the original signature. */
    public TextMessageContentEvent(String messageId, String delta, Long timestamp, Object rawEvent) {
        this(messageId, delta, timestamp, rawEvent, null);
    }

    /**
     * Creates a text-message-content event with the required fields.
     *
     * @param messageId the message identifier
     * @param delta     a chunk of text
     */
    public TextMessageContentEvent(String messageId, String delta) {
        this(messageId, delta, null, null);
    }

    @Override
    public EventType type() {
        return EventType.TEXT_MESSAGE_CONTENT;
    }
}
