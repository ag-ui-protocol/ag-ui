package com.agui.community.core.event;

import java.util.Map;
import java.util.Objects;

/**
 * Carries a chunk of streamed reasoning message content.
 *
 * @param messageId the message identifier, matching the
 *                  {@link ReasoningMessageStartEvent} (required)
 * @param delta     a chunk of reasoning text (required)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record ReasoningMessageContentEvent(String messageId, String delta, Long timestamp,
                                           Object rawEvent,
                                           String subagentRunId,
                                           Map<String, Object> metadata) implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public ReasoningMessageContentEvent(String messageId, String delta, Long timestamp,
                                        Object rawEvent,
                                        String subagentRunId) {
        this(messageId, delta, timestamp, rawEvent, subagentRunId, null);
    }

    public ReasoningMessageContentEvent {
        Objects.requireNonNull(messageId, "messageId must not be null");
        Objects.requireNonNull(delta, "delta must not be null");
    }

    /** Creates an event without subagent attribution using the original signature. */
    public ReasoningMessageContentEvent(String messageId, String delta, Long timestamp, Object rawEvent) {
        this(messageId, delta, timestamp, rawEvent, null);
    }

    /**
     * Creates a reasoning-message-content event with the required fields.
     *
     * @param messageId the message identifier
     * @param delta     a chunk of reasoning text
     */
    public ReasoningMessageContentEvent(String messageId, String delta) {
        this(messageId, delta, null, null);
    }

    @Override
    public EventType type() {
        return EventType.REASONING_MESSAGE_CONTENT;
    }
}
