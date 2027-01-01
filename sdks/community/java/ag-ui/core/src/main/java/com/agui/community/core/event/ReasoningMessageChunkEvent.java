package com.agui.community.core.event;

import java.util.Map;

/**
 * A self-contained chunk of a reasoning message that combines start, content
 * and end semantics. A metadata-only continuation may omit the delta.
 *
 * @param messageId the message identifier (required on the first chunk)
 * @param delta     a chunk of reasoning text, or
 *                  {@code null} (optional)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record ReasoningMessageChunkEvent(String messageId, String delta, Long timestamp,
                                         Object rawEvent,
                                         String subagentRunId,
                                         Map<String, Object> metadata) implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public ReasoningMessageChunkEvent(String messageId, String delta, Long timestamp,
                                      Object rawEvent,
                                      String subagentRunId) {
        this(messageId, delta, timestamp, rawEvent, subagentRunId, null);
    }

    /** Creates an event without subagent attribution using the original signature. */
    public ReasoningMessageChunkEvent(String messageId, String delta, Long timestamp, Object rawEvent) {
        this(messageId, delta, timestamp, rawEvent, null);
    }

    /**
     * Creates a reasoning-message-chunk event with a message id and delta.
     *
     * @param messageId the message identifier
     * @param delta     a chunk of reasoning text
     */
    public ReasoningMessageChunkEvent(String messageId, String delta) {
        this(messageId, delta, null, null);
    }

    @Override
    public EventType type() {
        return EventType.REASONING_MESSAGE_CHUNK;
    }
}
