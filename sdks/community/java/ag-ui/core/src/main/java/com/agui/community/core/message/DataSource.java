package com.agui.community.core.message;

import java.util.Objects;

/** Base64 data with its required MIME type. */
public record DataSource(String value, String mimeType) implements PartSource {
    public DataSource {
        Objects.requireNonNull(value, "value");
        Objects.requireNonNull(mimeType, "mimeType");
    }
}
