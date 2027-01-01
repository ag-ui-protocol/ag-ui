package com.agui.community.spring.server.core;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.CustomEvent;
import com.agui.community.core.event.Event;
import com.agui.community.core.event.EventType;
import com.agui.community.core.event.JsonPatchOperation;
import com.agui.community.core.event.RawEvent;
import com.agui.community.core.event.StateSnapshotEvent;
import com.agui.community.core.interrupt.OutcomeType;
import com.agui.community.core.interrupt.ResumeStatus;
import com.agui.community.core.interrupt.RunOutcome;
import com.agui.community.core.message.Message;
import com.agui.community.core.message.ReasoningMessage;
import com.agui.community.core.message.Role;
import com.agui.community.core.message.ToolCall;
import com.agui.community.core.serialization.SerializationException;
import com.agui.community.core.serialization.Serializer;
import com.agui.community.core.serialization.WireChecks;
import com.agui.community.spring.server.core.jackson.ContentModule;
import com.agui.community.spring.server.core.jackson.EventMixin;
import com.agui.community.spring.server.core.jackson.MessageMixin;
import com.agui.community.spring.server.core.jackson.RunOutcomeMixin;
import com.agui.community.spring.server.core.jackson.ToolCallMixin;
import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonDeserializer;
import com.fasterxml.jackson.databind.JsonSerializer;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializerProvider;
import com.fasterxml.jackson.databind.cfg.CoercionAction;
import com.fasterxml.jackson.databind.cfg.CoercionInputShape;
import com.fasterxml.jackson.databind.module.SimpleModule;
import com.fasterxml.jackson.databind.type.LogicalType;
import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * A {@link Serializer} backed by a Jackson {@link ObjectMapper}, configured to
 * handle the AG-UI sealed hierarchies polymorphically: {@link Event} keyed on
 * its {@code type} discriminator and {@link Message} keyed on its {@code role}
 * discriminator. The {@link Role} and {@link EventType} enums are read and
 * written using their AG-UI wire values.
 *
 * <p>The configuration is applied to a copy of the supplied mapper, so passing
 * Spring's shared {@code ObjectMapper} does not mutate it.
 *
 * <p>Shared by the WebFlux and WebMVC server modules.
 */
public final class JacksonSerializer implements Serializer {

    /** The RFC 6902 operations whose {@code value} member is required (and may be null). */
    private static final Set<String> VALUE_OPERATIONS = Set.of("add", "replace", "test");

    private interface ReasoningMixin {
        @JsonIgnore String name();
    }

    // Required JSON values may be null. Missing keys are still errors.
    private interface SnapshotMixin {
        @JsonInclude(JsonInclude.Include.ALWAYS) @JsonProperty(required = true) Object snapshot();
    }
    private interface CustomMixin {
        @JsonInclude(JsonInclude.Include.ALWAYS) @JsonProperty(required = true) Object value();
    }
    private interface RawMixin {
        @JsonInclude(JsonInclude.Include.ALWAYS) @JsonProperty(required = true) Object event();
    }

    private final ObjectMapper mapper;

    /** Creates a serializer backed by a freshly configured {@link ObjectMapper}. */
    public JacksonSerializer() {
        this(new ObjectMapper());
    }

    /**
     * Creates a serializer that applies AG-UI configuration to a copy of the
     * given mapper.
     *
     * @param mapper the mapper to base the configuration on (required)
     */
    public JacksonSerializer(ObjectMapper mapper) {
        this.mapper = configure(Objects.requireNonNull(mapper, "mapper must not be null").copy());
    }

    /**
     * Applies the AG-UI mix-ins, enum bindings and strict scalar settings to a mapper.
     *
     * @param mapper the mapper to configure (mutated and returned)
     * @return the configured mapper
     */
    public static ObjectMapper configure(ObjectMapper mapper) {
        mapper.configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
        mapper.disable(MapperFeature.ALLOW_COERCION_OF_SCALARS);
        mapper.disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT,
                DeserializationFeature.ACCEPT_SINGLE_VALUE_AS_ARRAY,
                DeserializationFeature.UNWRAP_SINGLE_VALUE_ARRAYS);
        mapper.enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        for (var shape : List.of(CoercionInputShape.Integer, CoercionInputShape.Float, CoercionInputShape.Boolean)) {
            mapper.coercionConfigFor(LogicalType.Textual).setCoercion(shape, CoercionAction.Fail);
        }
        // Omit absent record fields while preserving null entries in open JSON objects.
        mapper.setDefaultPropertyInclusion(JsonInclude.Value.construct(
                JsonInclude.Include.NON_NULL, JsonInclude.Include.ALWAYS));
        mapper.registerModule(new ContentModule());
        mapper.addMixIn(ReasoningMessage.class, ReasoningMixin.class);
        mapper.addMixIn(StateSnapshotEvent.class, SnapshotMixin.class);
        mapper.addMixIn(CustomEvent.class, CustomMixin.class);
        mapper.addMixIn(RawEvent.class, RawMixin.class);
        mapper.addMixIn(Event.class, EventMixin.class);
        mapper.addMixIn(Message.class, MessageMixin.class);
        mapper.addMixIn(RunOutcome.class, RunOutcomeMixin.class);
        mapper.addMixIn(ToolCall.class, ToolCallMixin.class);

        SimpleModule module = new SimpleModule("ag-ui");
        module.addSerializer(Role.class, new JsonSerializer<>() {
            @Override
            public void serialize(Role value, JsonGenerator gen, SerializerProvider serializers)
                    throws IOException {
                gen.writeString(value.value());
            }
        });
        module.addDeserializer(Role.class, new JsonDeserializer<>() {
            @Override
            public Role deserialize(JsonParser p, DeserializationContext ctxt) throws IOException {
                return Role.fromValue(p.getValueAsString());
            }
        });
        module.addSerializer(EventType.class, new JsonSerializer<>() {
            @Override
            public void serialize(EventType value, JsonGenerator gen, SerializerProvider serializers)
                    throws IOException {
                gen.writeString(value.value());
            }
        });
        module.addDeserializer(EventType.class, new JsonDeserializer<>() {
            @Override
            public EventType deserialize(JsonParser p, DeserializationContext ctxt) throws IOException {
                return EventType.fromValue(p.getValueAsString());
            }
        });
        module.addSerializer(OutcomeType.class, new JsonSerializer<>() {
            @Override
            public void serialize(OutcomeType value, JsonGenerator gen, SerializerProvider serializers)
                    throws IOException {
                gen.writeString(value.value());
            }
        });
        module.addDeserializer(OutcomeType.class, new JsonDeserializer<>() {
            @Override
            public OutcomeType deserialize(JsonParser p, DeserializationContext ctxt) throws IOException {
                return OutcomeType.fromValue(p.getValueAsString());
            }
        });
        module.addSerializer(ResumeStatus.class, new JsonSerializer<>() {
            @Override
            public void serialize(ResumeStatus value, JsonGenerator gen, SerializerProvider serializers)
                    throws IOException {
                gen.writeString(value.value());
            }
        });
        module.addDeserializer(ResumeStatus.class, new JsonDeserializer<>() {
            @Override
            public ResumeStatus deserialize(JsonParser p, DeserializationContext ctxt) throws IOException {
                return ResumeStatus.fromValue(p.getValueAsString());
            }
        });
        module.addDeserializer(JsonPatchOperation.class, new JsonDeserializer<>() {
            @Override
            public JsonPatchOperation deserialize(JsonParser parser, DeserializationContext context) throws IOException {
                Map<String, Object> fields = context.readValue(parser,
                        context.getTypeFactory().constructMapType(java.util.LinkedHashMap.class, String.class, Object.class));
                if (!(fields.remove("op") instanceof String op) || !(fields.remove("path") instanceof String path)) {
                    return context.reportInputMismatch(JsonPatchOperation.class, "Expected patch op and path");
                }
                if (VALUE_OPERATIONS.contains(op) && !fields.containsKey("value")) {
                    return context.reportInputMismatch(JsonPatchOperation.class, "Missing patch value");
                }
                boolean needsFrom = op.equals("move") || op.equals("copy");
                if (needsFrom && !(fields.get("from") instanceof String)) {
                    return context.reportInputMismatch(JsonPatchOperation.class, "Missing patch from");
                }
                String from = fields.get("from") instanceof String ? (String) fields.remove("from") : null;
                Object value = VALUE_OPERATIONS.contains(op) || fields.get("value") != null
                        ? fields.remove("value") : null;
                return new JsonPatchOperation(op, path, from, value, fields);
            }
        });
        // The schema requires "value" on add/replace/test even when it is null, which the
        // NON_NULL inclusion would drop; remove/move/copy define no "value", so a null there
        // is an absent member and stays omitted.
        module.addSerializer(JsonPatchOperation.class, new JsonSerializer<>() {
            @Override
            public void serialize(JsonPatchOperation value, JsonGenerator gen, SerializerProvider serializers)
                    throws IOException {
                gen.writeStartObject();
                gen.writeStringField("op", value.op());
                gen.writeStringField("path", value.path());
                if (Objects.nonNull(value.from())) {
                    gen.writeStringField("from", value.from());
                }
                if (VALUE_OPERATIONS.contains(value.op()) || Objects.nonNull(value.value())) {
                    gen.writeFieldName("value");
                    serializers.defaultSerializeValue(value.value(), gen);
                }
                for (var field : value.extensions().entrySet()) {
                    gen.writeObjectField(field.getKey(), field.getValue());
                }
                gen.writeEndObject();
            }
        });
        mapper.registerModule(module);
        return mapper;
    }

    @Override
    public Object parseTree(String json) {
        return deserialize(json, Object.class);
    }

    @Override
    public <T> T bind(Object tree, Class<T> type) {
        try {
            return mapper.convertValue(tree, type);
        } catch (IllegalArgumentException e) {
            throw new SerializationException("Failed to bind " + type.getName() + ": " + e.getMessage(), e);
        }
    }

    @Override
    public String serialize(Object value) {
        try {
            return mapper.writeValueAsString(value);
        } catch (IOException e) {
            throw new SerializationException("Failed to serialize " + value, e);
        }
    }

    @Override
    public <T> T deserialize(String json, Class<T> type) {
        try {
            if (type == RunAgentInput.class) return bind(WireChecks.input(parseTree(json)), type);
            return mapper.readValue(json, type);
        } catch (IOException e) {
            throw new SerializationException("Failed to deserialize to " + type.getName(), e);
        }
    }

    @Override
    public <T> List<T> deserializeList(String json, Class<T> elementType) {
        try {
            return mapper.readValue(json,
                    mapper.getTypeFactory().constructCollectionType(List.class, elementType));
        } catch (IOException e) {
            throw new SerializationException("Failed to deserialize list of " + elementType.getName(), e);
        }
    }
}
