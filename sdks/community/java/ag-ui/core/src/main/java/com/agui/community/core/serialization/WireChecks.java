package com.agui.community.core.serialization;

import com.agui.community.core.Protocol;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

/**
 * Checks decoded JSON before binding. Closed records copy only known fields.
 * A null returned by a union reader means an unknown variant, so its parent
 * omits the field, drops the list item, or drops itself if the field is required.
 * Open payloads pass through untouched.
 */
public final class WireChecks {
    private WireChecks() {}

    /** Checks a request received from a client, preserving its declared version. */
    public static Map<String, Object> input(Object tree) {
        Fields f = new Fields(tree);
        f.strings("threadId", "runId");
        f.optionalStrings("protocolVersion", "parentRunId");
        f.optional("state", "forwardedProps");
        f.array("messages", true, WireChecks::message);
        f.array("context", false, item -> {
            Fields context = new Fields(item);
            context.strings("description", "value");
            return context.out;
        });
        f.array("tools", false, item -> {
            Fields tool = new Fields(item);
            tool.strings("name", "description");
            tool.optional("parameters");
            tool.metadata();
            return tool.out;
        });
        f.array("resume", false, item -> {
            Fields entry = new Fields(item);
            if (!Set.of("resolved", "cancelled").contains(entry.string("status"))) return null;
            entry.string("interruptId");
            entry.optional("payload");
            entry.metadata();
            return entry.out;
        });
        return f.out;
    }

    /** Declares this client's version and removes display-only activity from history. */
    public static Map<String, Object> outgoing(Object tree) {
        var request = input(tree);
        request.put("protocolVersion", Protocol.PROTOCOL_VERSION);
        ((List<?>) request.get("messages")).removeIf(m -> "activity".equals(((Map<?, ?>) m).get("role")));
        return request;
    }

    private static Object message(Object item) {
        Fields f = new Fields(item);
        String role = f.string("role");
        switch (role) {
            case "activity" -> {
                f.string("activityType");
                f.object("content");
            }
            case "developer", "system" -> f.string("content");
            case "reasoning" -> f.string("content");
            case "assistant" -> {
                f.optionalStrings("content");
                f.array("toolCalls", false, call -> {
                    Fields tool = new Fields(call);
                    tool.literal("type", "function");
                    tool.string("id");
                    tool.optionalStrings("encryptedValue");
                    tool.metadata();
                    Fields function = new Fields(tool.required("function"));
                    function.strings("name", "arguments");
                    tool.out.put("function", function.out);
                    return tool.out;
                });
            }
            case "user", "tool" -> {
                f.content();
                if (role.equals("tool")) {
                    f.string("toolCallId");
                    f.optionalStrings("error");
                }
            }
            default -> { return null; }
        }
        f.string("id");
        if (!role.equals("activity")) f.optionalStrings("encryptedValue");
        if (Set.of("developer", "system", "assistant", "user").contains(role)) f.optionalStrings("name");
        f.optionalStrings("subagentRunId");
        f.metadata();
        return f.out;
    }

    private static Object part(Object item) {
        Fields part = new Fields(item);
        switch (part.string("type")) {
            case "text" -> part.string("text");
            case "image", "audio", "video", "document" -> {
                Fields source = new Fields(part.required("source"));
                switch (source.string("type")) {
                    case "data" -> source.string("mimeType");
                    case "url" -> source.optionalStrings("mimeType");
                    case "file" -> source.optionalStrings("mimeType", "provider");
                    default -> { return null; }
                }
                source.string("value");
                part.out.put("source", source.out);
            }
            default -> { return null; }
        }
        part.optionalStrings("id");
        part.optional("metadata");
        return part.out;
    }

    /** Returns null when the frame has an unknown event type or required union member. */
    public static Map<String, Object> event(Object tree) {
        Fields f = new Fields(tree);
        String type = f.string("type");
        switch (type) {
            case "RUN_STARTED" -> {
                f.strings("threadId", "runId");
                f.optionalStrings("parentRunId", "protocolVersion");
                if (f.in.containsKey("input")) f.out.put("input", input(f.in.get("input")));
            }
            case "RUN_FINISHED" -> {
                f.strings("threadId", "runId");
                f.optional("result");
                f.outcome(false);
                f.usage();
            }
            case "RUN_ERROR" -> {
                f.string("message");
                f.optionalStrings("code");
                f.usage();
            }
            case "SUBAGENT_STARTED" -> {
                f.strings("subagentRunId", "name");
                f.optionalStrings("description", "parentSubagentRunId", "parentToolCallId", "parentMessageId");
            }
            case "SUBAGENT_FINISHED" -> {
                f.string("subagentRunId");
                f.optional("result");
                f.outcome(true);
            }
            case "SUBAGENT_ERROR" -> {
                f.strings("subagentRunId", "message");
                f.optionalStrings("code");
            }
            case "STEP_STARTED", "STEP_FINISHED" -> f.string("stepName");
            case "TEXT_MESSAGE_START", "TEXT_MESSAGE_CHUNK" -> {
                if (type.equals("TEXT_MESSAGE_START")) f.string("messageId");
                else f.optionalStrings("messageId", "delta");
                f.optionalStrings("name", "role");
                if (f.out.containsKey("role") && !Set.of("developer", "system", "assistant", "user")
                        .contains(f.out.get("role"))) f.out.remove("role");
            }
            case "TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT" -> f.strings("messageId", "delta");
            case "TEXT_MESSAGE_END", "REASONING_MESSAGE_END", "REASONING_START", "REASONING_END" ->
                    f.string("messageId");
            case "REASONING_MESSAGE_START" -> {
                f.string("messageId");
                f.literal("role", "reasoning");
            }
            case "REASONING_MESSAGE_CHUNK" -> f.optionalStrings("messageId", "delta");
            case "REASONING_ENCRYPTED_VALUE" -> {
                if (!Set.of("message", "tool-call").contains(f.string("subtype"))) return null;
                f.strings("entityId", "encryptedValue");
            }
            case "TOOL_CALL_START" -> {
                f.strings("toolCallId", "toolCallName");
                f.optionalStrings("parentMessageId");
            }
            case "TOOL_CALL_ARGS" -> f.strings("toolCallId", "delta");
            case "TOOL_CALL_END" -> f.string("toolCallId");
            case "TOOL_CALL_CHUNK" -> f.optionalStrings("toolCallId", "toolCallName", "parentMessageId", "delta");
            case "TOOL_CALL_RESULT" -> {
                f.strings("messageId", "toolCallId");
                if (f.in.containsKey("role")) f.literal("role", "tool");
                f.content();
            }
            case "MESSAGES_SNAPSHOT" -> f.array("messages", true, WireChecks::message);
            case "ACTIVITY_SNAPSHOT" -> {
                f.strings("messageId", "activityType");
                f.object("content");
                f.optional("replace");
                if (f.out.containsKey("replace") && !(f.out.get("replace") instanceof Boolean)) {
                    throw new SerializationException("Expected boolean: replace");
                }
            }
            case "ACTIVITY_DELTA" -> {
                f.strings("messageId", "activityType");
                f.array("patch", true, WireChecks::patch);
            }
            case "STATE_DELTA" -> f.array("delta", true, WireChecks::patch);
            case "STATE_SNAPSHOT" -> f.out.put("snapshot", f.required("snapshot"));
            case "CUSTOM" -> {
                f.string("name");
                f.out.put("value", f.required("value"));
            }
            case "RAW" -> {
                f.out.put("event", f.required("event"));
                f.optionalStrings("source");
            }
            default -> { return null; }
        }
        if (!type.startsWith("RUN_") && !type.equals("MESSAGES_SNAPSHOT")) f.optionalStrings("subagentRunId");
        f.integer("timestamp", -MAX_INTEGER);
        f.optional("rawEvent");
        f.metadata();
        return f.out;
    }

    private static final long MAX_INTEGER = 9_007_199_254_740_991L;

    private static Object patch(Object item) {
        Fields f = new Fields(item);
        switch (f.string("op")) {
            case "add", "replace", "test" -> f.required("value");
            case "move", "copy" -> pointer(f.string("from"));
            case "remove" -> { }
            default -> { return null; }
        }
        pointer(f.string("path"));
        return item; // RFC 6902 explicitly leaves operation objects open.
    }

    private static void pointer(String path) {
        if (!path.isEmpty() && !path.startsWith("/") || path.matches("(?s).*~(?![01]).*")) {
            throw new SerializationException("Invalid JSON pointer");
        }
    }

    private static Object interrupt(Object item) {
        Fields f = new Fields(item);
        f.strings("id", "reason");
        f.optionalStrings("message", "toolCallId", "expiresAt", "subagentRunId");
        if (f.in.containsKey("responseSchema")) f.object("responseSchema");
        f.metadata();
        return f.out;
    }

    private static Object identifier(Object item) {
        if (!(item instanceof String)) throw new SerializationException("Expected a string ID");
        return item;
    }

    private static final class Fields {
        final Map<?, ?> in;
        final Map<String, Object> out = new LinkedHashMap<>();

        Fields(Object value) {
            if (!(value instanceof Map<?, ?> map)) {
                throw new SerializationException(value instanceof List<?>
                        ? "expected object, received array" : "expected object");
            }
            in = map;
        }

        Object required(String key) {
            if (!in.containsKey(key)) throw new SerializationException("Missing " + key);
            return in.get(key);
        }

        String string(String key) {
            if (!(required(key) instanceof String text)) throw new SerializationException("Expected string: " + key);
            out.put(key, text);
            return text;
        }

        void literal(String key, String expected) {
            if (!expected.equals(string(key))) throw new SerializationException(key + ": expected " + expected);
        }

        void strings(String... keys) {
            for (String key : keys) string(key);
        }

        void optionalStrings(String... keys) {
            for (String key : keys) if (in.containsKey(key)) string(key);
        }

        void optional(String... keys) {
            for (String key : keys) {
                if (!in.containsKey(key)) continue;
                if (in.get(key) == null) throw new SerializationException("Unexpected null: " + key);
                out.put(key, in.get(key));
            }
        }

        void object(String key) {
            if (!(required(key) instanceof Map<?, ?> map)) throw new SerializationException("Expected object: " + key);
            out.put(key, map);
        }

        void integer(String key, long min) {
            if (!in.containsKey(key)) return;
            if (!(in.get(key) instanceof Number n) || !Double.isFinite(n.doubleValue())
                    || n.doubleValue() != n.longValue() || n.longValue() < min || n.longValue() > MAX_INTEGER) {
                throw new SerializationException("Expected a safe integer: " + key);
            }
            out.put(key, n.longValue());
        }

        void usage() {
            array("usage", false, item -> {
                Fields usage = new Fields(item);
                usage.optionalStrings("provider", "model");
                for (String key : List.of("inputTokens", "outputTokens", "totalTokens", "reasoningTokens",
                        "cachedInputTokens", "cacheWriteInputTokens")) usage.integer(key, 0);
                return usage.out;
            });
        }

        void outcome(boolean subagent) {
            if (!in.containsKey("outcome")) return;
            Fields outcome = new Fields(in.get("outcome"));
            String type = outcome.string("type");
            if (subagent) {
                if (type.equals("suspended")) outcome.array("interruptIds", false, WireChecks::identifier);
                else if (!type.equals("success")) return;
            } else {
                switch (type) {
                    case "success" -> outcome.array("pendingToolCallIds", false, WireChecks::identifier);
                    case "interrupt" -> {
                        outcome.array("interrupts", true, WireChecks::interrupt);
                        if (((List<?>) outcome.out.get("interrupts")).isEmpty()) {
                            throw new SerializationException("Expected at least one interrupt");
                        }
                    }
                    case "cancelled" -> { }
                    default -> { return; }
                }
            }
            out.put("outcome", outcome.out);
        }

        void metadata() {
            if (in.containsKey("metadata")) object("metadata");
        }

        void content() {
            if (required("content") instanceof String) string("content");
            else array("content", true, WireChecks::part);
        }

        void array(String key, boolean required, Function<Object, Object> read) {
            if (!required && !in.containsKey(key)) return;
            if (!(required(key) instanceof List<?> values)) throw new SerializationException("Expected array: " + key);
            List<Object> result = new ArrayList<>();
            for (Object value : values) {
                Object checked = read.apply(value);
                if (checked != null) result.add(checked);
            }
            out.put(key, result);
        }
    }
}
