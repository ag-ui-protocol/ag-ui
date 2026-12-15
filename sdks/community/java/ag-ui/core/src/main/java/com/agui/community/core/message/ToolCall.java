package com.agui.community.core.message;

import java.util.Map;
import java.util.Objects;

/**
 * A tool call requested by the assistant, as carried on an
 * {@link AssistantMessage}.
 *
 * @param id       a unique identifier for the tool call (required)
 * @param function the function to invoke (required)
 * @param metadata open application metadata, or null when omitted
 * @param encryptedValue opaque provider data for replay, if present
 * @see <a href="https://docs.ag-ui.com/concepts/messages">AG-UI Messages</a>
 */
public record ToolCall(String id, FunctionCall function,
                       Map<String, Object> metadata,
                       String encryptedValue) {

    /** Retains the previous constructor for callers omitting additional wire fields. */
    public ToolCall(String id, FunctionCall function,
                    Map<String, Object> metadata) {
        this(id, function, metadata, null);
    }

    /** Retains the previous constructor for callers omitting metadata. */
    public ToolCall(String id, FunctionCall function) {
        this(id, function, null);
    }

    /** The only supported tool call type in the AG-UI protocol. */
    public static final String TOOL_CALL_TYPE = "function";

    public ToolCall {
        Objects.requireNonNull(id, "id must not be null");
        Objects.requireNonNull(function, "function must not be null");
    }

    /**
     * @return the tool call type, always {@value #TOOL_CALL_TYPE}
     */
    public String type() {
        return TOOL_CALL_TYPE;
    }
}
