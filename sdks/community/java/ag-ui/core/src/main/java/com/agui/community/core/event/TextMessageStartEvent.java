package com.agui.community.core.event;

import com.agui.community.core.message.Role;
import java.util.Map;
import java.util.Objects;

/**
 * Signals the start of a streamed text message.
 *
 * @param messageId the unique message identifier (required)
 * @param role      the role of the sender (optional)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @param name optional participant name
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record TextMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent,
                                    String subagentRunId,
                                    Map<String, Object> metadata,
                                    String name)
        implements Event {

    /** Retains the previous constructor for callers omitting the participant name. */
    public TextMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent,
                                 String subagentRunId,
                                 Map<String, Object> metadata) {
        this(messageId, role, timestamp, rawEvent, subagentRunId, metadata, null);
    }

    /** Retains the previous constructor for callers omitting metadata. */
    public TextMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent,
                                 String subagentRunId) {
        this(messageId, role, timestamp, rawEvent, subagentRunId, null);
    }

    public TextMessageStartEvent {
        Objects.requireNonNull(messageId, "messageId must not be null");
    }

    /** Creates an event without subagent attribution using the original signature. */
    public TextMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent) {
        this(messageId, role, timestamp, rawEvent, null);
    }

    /**
     * Creates a text-message-start event with the required fields.
     *
     * @param messageId the unique message identifier
     * @param role      the role of the sender
     */
    public TextMessageStartEvent(String messageId, Role role) {
        this(messageId, role, null, null);
    }

    @Override
    public EventType type() {
        return EventType.TEXT_MESSAGE_START;
    }
}
