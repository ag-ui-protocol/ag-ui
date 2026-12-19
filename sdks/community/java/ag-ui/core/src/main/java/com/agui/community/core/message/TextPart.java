package com.agui.community.core.message;

import java.util.Objects;

/** Text with optional identity and application data. */
public record TextPart(String text, String id, Object metadata) implements ContentPart {
    public TextPart {
        Objects.requireNonNull(text, "text");
    }
}
