package com.agui.community.core.message;

import java.util.Map;
import java.util.Objects;

/** A structured, display-only activity included in message snapshots. */
public record ActivityMessage(String id, String activityType, Map<String, Object> content,
                              Map<String, Object> metadata, String subagentRunId) implements Message {
    public ActivityMessage {
        Objects.requireNonNull(id, "id");
        Objects.requireNonNull(activityType, "activityType");
        Objects.requireNonNull(content, "content");
    }

    @Override
    public Role role() {
        return Role.ACTIVITY;
    }
}
