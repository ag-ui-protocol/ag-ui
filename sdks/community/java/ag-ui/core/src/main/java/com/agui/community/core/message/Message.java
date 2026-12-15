package com.agui.community.core.message;

import java.util.Map;

/**
 * A single message in an AG-UI conversation.
 *
 * <p>This is a sealed type: every message has an {@link #id()} and a
 * {@link #role()}, and is one of the concrete message types permitted below.
 * Use a {@code switch} on the implementation type to handle each variant
 * exhaustively.
 *
 * @see <a href="https://docs.ag-ui.com/concepts/messages">AG-UI Messages</a>
 */
public sealed interface Message
        permits DeveloperMessage, SystemMessage, AssistantMessage, UserMessage, ToolMessage,
                ReasoningMessage, ActivityMessage {

    /**
     * @return the unique identifier of this message (required)
     */
    String id();

    /**
     * @return the role of the participant that produced this message
     */
    Role role();

    /**
     * @return the role-specific content of this message, or {@code null} when absent
     *         (content is optional on {@link AssistantMessage})
     */
    Object content();

    /** Opaque reasoning data when supported by the role. */
    default String encryptedValue() { return null; }

    /** The producing subagent, or null for the parent. */
    String subagentRunId();

    /** Open application metadata. The ag-ui namespace is reserved for the protocol. */
    Map<String, Object> metadata();
}
