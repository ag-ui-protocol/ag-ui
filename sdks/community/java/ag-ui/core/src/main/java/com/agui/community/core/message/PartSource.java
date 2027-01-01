package com.agui.community.core.message;

/** Inline data, a URL, or a provider file handle. */
public sealed interface PartSource permits DataSource, UrlSource, FileSource {
    String value();
    String mimeType();
}
