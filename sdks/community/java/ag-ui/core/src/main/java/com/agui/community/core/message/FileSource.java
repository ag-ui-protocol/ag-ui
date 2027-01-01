package com.agui.community.core.message;

import java.util.Objects;

/** Opaque provider handle for an already uploaded file. */
public record FileSource(String value, String provider, String mimeType) implements PartSource {
    public FileSource {
        Objects.requireNonNull(value, "value");
    }
}
