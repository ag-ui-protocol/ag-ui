package com.agui.community.core.event;

import com.agui.community.core.message.Role;
import java.util.Map;
import java.util.Objects;

/**
 * Signals the start of a streamed reasoning message.
 *
 * @param messageId the unique message identifier (required)
 * @param role      the role of the sender; always {@link Role#REASONING}
 *                  (required)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record ReasoningMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent,
                                         String subagentRunId,
                                         Map<String, Object> metadata)
        implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public ReasoningMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent,
                                      String subagentRunId) {
        this(messageId, role, timestamp, rawEvent, subagentRunId, null);
    }

    public ReasoningMessageStartEvent {
        Objects.requireNonNull(messageId, "messageId must not be null");
        role = role == null ? Role.REASONING : role;
        if (role != Role.REASONING) {
            throw new IllegalArgumentException("role must be " + Role.REASONING + " but was " + role);
        }
    }

    /** Creates an event without subagent attribution using the original signature. */
    public ReasoningMessageStartEvent(String messageId, Role role, Long timestamp, Object rawEvent) {
        this(messageId, role, timestamp, rawEvent, null);
    }

    /**
     * Creates a reasoning-message-start event from a message id, defaulting the
     * role to {@link Role#REASONING}.
     *
     * @param messageId the unique message identifier
     */
    public ReasoningMessageStartEvent(String messageId) {
        this(messageId, Role.REASONING, null, null);
    }

    /**
     * Creates a reasoning-message-start event without an explicit role,
     * defaulting it to {@link Role#REASONING}. Preserves backward compatibility
     * with callers written against the original three-argument record.
     *
     * @param messageId the unique message identifier
     * @param timestamp the event creation time in epoch milliseconds, or
     *                  {@code null}
     * @param rawEvent  the original event this was transformed from, or
     *                  {@code null}
     */
    public ReasoningMessageStartEvent(String messageId, Long timestamp, Object rawEvent) {
        this(messageId, Role.REASONING, timestamp, rawEvent);
    }

    @Override
    public EventType type() {
        return EventType.REASONING_MESSAGE_START;
    }
}
