package com.agui.community.core.message;

import java.util.Objects;

/** Audio content with an optional part identifier and application data. */
public record AudioPart(PartSource source, String id, Object metadata) implements ContentPart {
    public AudioPart {
        Objects.requireNonNull(source, "source");
    }
}
