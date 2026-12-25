package com.agui.community.core.message;

import java.util.Map;
import java.util.Objects;

/**
 * A message from the developer, typically carrying instructions for the agent.
 *
 * @param id      the unique identifier of this message (required)
 * @param content the textual content of this message (required)
 * @param name    an optional name for the participant, or {@code null}
 * @param metadata open application metadata, or null when omitted
 * @param subagentRunId the producing subagent invocation, if any
 * @param encryptedValue opaque provider data for replay, if present
 * @see <a href="https://docs.ag-ui.com/concepts/messages">AG-UI Messages</a>
 */
public record DeveloperMessage(String id, String content, String name,
                               Map<String, Object> metadata,
                               String encryptedValue, String subagentRunId) implements Message {

    /** Retains the previous constructor for callers omitting additional wire fields. */
    public DeveloperMessage(String id, String content, String name,
                            Map<String, Object> metadata) {
        this(id, content, name, metadata, null, null);
    }

    /** Retains the previous constructor for callers omitting metadata. */
    public DeveloperMessage(String id, String content, String name) {
        this(id, content, name, null);
    }

    public DeveloperMessage {
        Objects.requireNonNull(id, "id must not be null");
        Objects.requireNonNull(content, "content must not be null");
    }

    /**
     * Creates a developer message without a name.
     *
     * @param id      the unique identifier of this message
     * @param content the textual content of this message
     */
    public DeveloperMessage(String id, String content) {
        this(id, content, null);
    }

    @Override
    public Role role() {
        return Role.DEVELOPER;
    }
}
