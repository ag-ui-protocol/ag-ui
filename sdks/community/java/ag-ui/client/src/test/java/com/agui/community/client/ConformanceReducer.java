package com.agui.community.client;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.github.fge.jsonpatch.JsonPatch;
import com.github.fge.jsonpatch.JsonPatchException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;

/** Test-only consumer of the actual delivered events. Never reads the expected messages or state. */
final class ConformanceReducer {
    private static final JsonNodeFactory JSON = JsonNodeFactory.instance;
    private final List<ObjectNode> messages = new ArrayList<>();
    private JsonNode state;

    ConformanceReducer(JsonNode input, ArrayNode delivered) throws IOException {
        state = input.has("state") ? input.get("state") : JSON.objectNode();
        reconcile(input.path("messages"));
        for (JsonNode event : delivered) apply(event);
    }

    ArrayNode messages() {
        return JSON.arrayNode().addAll(messages);
    }

    JsonNode state() {
        return state;
    }

    private void apply(JsonNode event) throws IOException {
        String type = event.get("type").asText();
        String id = event.path("messageId").textValue();
        String callId = event.path("toolCallId").textValue();
        switch (type) {
            case "TEXT_MESSAGE_START", "REASONING_MESSAGE_START" -> {
                ObjectNode message = find(messages, id);
                if (message == null) {
                    String role = type.equals("TEXT_MESSAGE_START") ? event.path("role").asText("assistant") : "reasoning";
                    message = create(id, role, event).put("content", "");
                    if (event.has("name")) message.set("name", event.get("name"));
                    messages.add(message);
                }
                merge(message, event);
            }
            case "TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "REASONING_MESSAGE_END" -> {
                ObjectNode message = find(messages, id);
                if (event.has("delta")) {
                    message.put("content", message.path("content").asText("") + event.get("delta").asText());
                }
                merge(message, event);
            }
            case "TOOL_CALL_START" -> startCall(callId, event);
            case "TOOL_CALL_ARGS", "TOOL_CALL_END" -> {
                ObjectNode call = find(callOwner(callId).path("toolCalls"), callId);
                if (event.has("delta")) {
                    var function = call.withObject("/function");
                    function.put("arguments", function.path("arguments").asText() + event.get("delta").asText());
                }
                merge(call, event);
            }
            case "TOOL_CALL_RESULT" -> result(id, callId, event);
            case "ACTIVITY_SNAPSHOT" -> {
                ObjectNode message = find(messages, id);
                if (message == null) {
                    message = create(id, "activity", event);
                    messages.add(message);
                }
                if (!message.has("content") || event.path("replace").asBoolean(true)) {
                    message.set("content", event.get("content"));
                    message.set("activityType", event.get("activityType"));
                    attribute(message, event);
                }
                merge(message, event);
            }
            case "ACTIVITY_DELTA" -> {
                ObjectNode message = find(messages, id);
                if (message == null || !role(message).equals("activity")) return;
                message.set("content", patch(message.get("content"), event.get("patch")));
                message.set("activityType", event.get("activityType"));
                merge(message, event);
            }
            case "MESSAGES_SNAPSHOT" -> reconcile(event.get("messages"));
            case "STATE_SNAPSHOT" -> state = event.get("snapshot");
            case "STATE_DELTA" -> state = patch(state, event.get("delta"));
            default -> { }
        }
    }

    // Match the TypeScript reducer's resolveOrCreateAssistantMessage fallback for missing
    // parents and collisions with a non-assistant. Replaying a start must not duplicate the call.
    private void startCall(String id, JsonNode event) {
        ObjectNode owner = callOwner(id);
        ObjectNode call;
        if (owner != null) {
            call = find(owner.path("toolCalls"), id);
        } else {
            String parent = event.path("parentMessageId").asText(id);
            owner = find(messages, parent);
            if (owner == null || !role(owner).equals("assistant")) {
                owner = create(owner == null ? parent : id, "assistant", event);
                messages.add(owner);
            }
            call = owner.withArray("toolCalls").addObject().put("id", id).put("type", "function");
            call.putObject("function").put("arguments", "");
        }
        call.withObject("/function").set("name", event.get("toolCallName"));
        merge(call, event);
    }

    private ObjectNode callOwner(String id) {
        for (int i = messages.size() - 1; i >= 0; i--) {
            ObjectNode message = messages.get(i);
            if (find(message.path("toolCalls"), id) != null) return message;
        }
        return null;
    }

    private void result(String id, String callId, JsonNode event) {
        ObjectNode tool = find(messages, id);
        if (tool == null || !callId.equals(tool.path("toolCallId").textValue())) {
            tool = create(id, "tool", event).put("toolCallId", callId);
            ObjectNode owner = callOwner(callId);
            int index = owner == null ? messages.size() : messages.indexOf(owner) + 1;
            while (index < messages.size() && Set.of("tool", "activity").contains(role(messages.get(index)))) index++;
            messages.add(index, tool);
        }
        attribute(tool, event);
        tool.set("content", event.get("content"));
        merge(tool, event);
    }

    // 1.0 events/state: replace matching IDs in place. Omitted activity and reasoning
    // survive only when the snapshot does not claim that role.
    private void reconcile(JsonNode snapshot) {
        var pending = new LinkedHashMap<String, ObjectNode>();
        var clientOnly = new HashSet<>(Set.of("activity", "reasoning"));
        for (JsonNode next : snapshot) {
            pending.put(next.get("id").asText(), next.deepCopy());
            clientOnly.remove(role(next));
        }
        var it = messages.listIterator();
        while (it.hasNext()) {
            ObjectNode current = it.next();
            ObjectNode replacement = pending.remove(current.get("id").asText());
            if (replacement != null) it.set(replacement);
            else if (!clientOnly.contains(role(current))) it.remove();
        }
        messages.addAll(pending.values());
    }

    private static ObjectNode find(Iterable<? extends JsonNode> items, String id) {
        for (JsonNode item : items) {
            if (id.equals(item.path("id").textValue())) return (ObjectNode) item;
        }
        return null;
    }

    private static String role(JsonNode message) {
        return message.path("role").asText();
    }

    private static ObjectNode create(String id, String role, JsonNode event) {
        var message = JSON.objectNode().put("id", id).put("role", role);
        attribute(message, event);
        return message;
    }

    private static void attribute(ObjectNode message, JsonNode event) {
        if (event.has("subagentRunId")) message.set("subagentRunId", event.get("subagentRunId"));
        else message.remove("subagentRunId");
    }

    private static void merge(ObjectNode target, JsonNode event) {
        // 1.0 basic/metadata: shallow last-write-wins, including explicit nulls.
        if (event.get("metadata") instanceof ObjectNode metadata) target.withObject("/metadata").setAll(metadata);
    }

    private static JsonNode patch(JsonNode prior, JsonNode operations) throws IOException {
        // 1.0 basic/patterns/snapshots: a failed operation invalidates the entire patch.
        try {
            return JsonPatch.fromJson(operations).apply(prior.deepCopy());
        } catch (JsonPatchException failure) {
            System.getLogger(ConformanceReducer.class.getName()).log(System.Logger.Level.WARNING,
                    "Skipping unappliable patch: " + failure.getMessage());
            return prior;
        }
    }
}
