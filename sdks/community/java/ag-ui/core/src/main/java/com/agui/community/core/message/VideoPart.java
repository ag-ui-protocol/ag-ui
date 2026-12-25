package com.agui.community.core.message;

import java.util.Objects;

/** Video content with an optional part identifier and application data. */
public record VideoPart(PartSource source, String id, Object metadata) implements ContentPart {
    public VideoPart {
        Objects.requireNonNull(source, "source");
    }
}
