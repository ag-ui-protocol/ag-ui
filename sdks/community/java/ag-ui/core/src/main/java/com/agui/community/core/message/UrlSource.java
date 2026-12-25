package com.agui.community.core.message;

import java.util.Objects;

/** A URL and optional MIME type. */
public record UrlSource(String value, String mimeType) implements PartSource {
    public UrlSource {
        Objects.requireNonNull(value, "value");
    }
}
