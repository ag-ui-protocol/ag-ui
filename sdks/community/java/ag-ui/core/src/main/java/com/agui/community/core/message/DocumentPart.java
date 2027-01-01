package com.agui.community.core.message;

import java.util.Objects;

/** Document content with an optional part identifier and application data. */
public record DocumentPart(PartSource source, String id, Object metadata) implements ContentPart {
    public DocumentPart {
        Objects.requireNonNull(source, "source");
    }
}
