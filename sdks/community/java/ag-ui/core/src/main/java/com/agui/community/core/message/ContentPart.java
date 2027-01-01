package com.agui.community.core.message;

/** An individually addressable part. Part metadata can be any non-null JSON value. */
public sealed interface ContentPart permits TextPart, ImagePart, AudioPart, VideoPart, DocumentPart {
    String id();
    Object metadata();
}
