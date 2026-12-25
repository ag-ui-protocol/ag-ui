package com.agui.community.core.message;

import java.util.Objects;

/** Image content with an optional part identifier and application data. */
public record ImagePart(PartSource source, String id, Object metadata) implements ContentPart {
    public ImagePart {
        Objects.requireNonNull(source, "source");
    }
}
