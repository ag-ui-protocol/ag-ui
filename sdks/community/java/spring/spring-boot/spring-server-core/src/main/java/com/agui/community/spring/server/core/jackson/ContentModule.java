package com.agui.community.spring.server.core.jackson;

import com.agui.community.core.message.*;
import com.fasterxml.jackson.annotation.JsonSubTypes;
import com.fasterxml.jackson.annotation.JsonTypeInfo;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.module.SimpleModule;
import java.io.IOException;
import java.util.List;

/** Maps content to its unwrapped JSON string or array representation. */
public final class ContentModule extends SimpleModule {
    @JsonTypeInfo(use = JsonTypeInfo.Id.NAME, property = "type")
    @JsonSubTypes({
            @JsonSubTypes.Type(value = TextPart.class, name = "text"),
            @JsonSubTypes.Type(value = ImagePart.class, name = "image"),
            @JsonSubTypes.Type(value = AudioPart.class, name = "audio"),
            @JsonSubTypes.Type(value = VideoPart.class, name = "video"),
            @JsonSubTypes.Type(value = DocumentPart.class, name = "document")
    })
    private interface PartMixin {}

    @JsonTypeInfo(use = JsonTypeInfo.Id.NAME, property = "type")
    @JsonSubTypes({
            @JsonSubTypes.Type(value = DataSource.class, name = "data"),
            @JsonSubTypes.Type(value = UrlSource.class, name = "url"),
            @JsonSubTypes.Type(value = FileSource.class, name = "file")
    })
    private interface SourceMixin {}

    public ContentModule() {
        setMixInAnnotation(ContentPart.class, PartMixin.class);
        setMixInAnnotation(PartSource.class, SourceMixin.class);
        addSerializer(Content.class, new JsonSerializer<>() {
            @Override
            public void serialize(Content content, JsonGenerator gen, SerializerProvider provider) throws IOException {
                if (content instanceof Content.Text text) {
                    gen.writeString(text.value());
                } else {
                    var type = provider.getTypeFactory().constructCollectionType(List.class, ContentPart.class);
                    provider.findValueSerializer(type).serialize(content.parts(), gen, provider);
                }
            }
        });
        addDeserializer(Content.class, new JsonDeserializer<>() {
            @Override
            public Content deserialize(JsonParser parser, DeserializationContext context) throws IOException {
                if (parser.hasToken(JsonToken.VALUE_STRING)) return new Content.Text(parser.getText());
                if (!parser.isExpectedStartArrayToken()) {
                    return context.reportInputMismatch(Content.class, "Expected a string or content parts");
                }
                var type = context.getTypeFactory().constructCollectionType(List.class, ContentPart.class);
                return new Content.Parts(context.readValue(parser, type));
            }
        });
    }
}
