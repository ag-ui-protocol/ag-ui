package com.agui.community.core.message;

import java.util.List;
import java.util.Objects;

/** A JSON string or an ordered array of content parts. These representations stay distinct. */
public sealed interface Content {
    /** A uniform view for consumers that process content one part at a time. */
    List<ContentPart> parts();

    /** Plain text on the wire. */
    record Text(String value) implements Content {
        public Text {
            Objects.requireNonNull(value, "value");
        }

        @Override
        public List<ContentPart> parts() {
            return List.of(new TextPart(value, null, null));
        }
    }

    /** An array, including an empty array or a single text part. */
    record Parts(List<ContentPart> parts) implements Content {
        public Parts {
            parts = List.copyOf(parts);
        }
    }
}
