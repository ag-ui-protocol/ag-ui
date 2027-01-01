package com.agui.community.client;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Consumer;

/** At most one shorthand item per owner. Null is the parent agent's lane. */
final class ChunkExpander {
    private final Map<String, Item> lanes = new LinkedHashMap<>();
    private final RunVerifier verifier;
    private final Consumer<Map<String, Object>> emit;

    ChunkExpander(RunVerifier verifier, Consumer<Map<String, Object>> emit) {
        this.verifier = verifier;
        this.emit = emit;
    }

    void accept(Map<String, Object> frame) {
        String owner = (String) frame.get("subagentRunId");
        String type = (String) frame.get("type");
        switch (type) {
            case "TEXT_MESSAGE_CHUNK", "REASONING_MESSAGE_CHUNK", "TOOL_CALL_CHUNK" -> {
                expand(frame, owner, type);
                return;
            }
            case "RUN_STARTED", "RUN_FINISHED", "RUN_ERROR", "MESSAGES_SNAPSHOT" -> {
                lanes.values().forEach(item -> emit.accept(item.end()));
                lanes.clear();
            }
            case "RAW", "ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA", "REASONING_ENCRYPTED_VALUE",
                    "SUBAGENT_STARTED" -> { }
            default -> close(verifier.laneFor(frame));
        }
        emit.accept(frame);
    }

    private void close(String owner) {
        Item item = lanes.remove(owner);
        if (item != null) emit.accept(item.end());
    }

    private void expand(Map<String, Object> chunk, String owner, String type) {
        String kind = type.substring(0, type.length() - "_CHUNK".length());
        String idKey = kind.equals("TOOL_CALL") ? "toolCallId" : "messageId";
        String id = (String) chunk.get(idKey);
        if (owner == null) {
            Item parent = lanes.get(null);
            if (id != null || parent == null || !parent.kind.equals(kind)) {
                Item match = null;
                for (Item candidate : lanes.values()) {
                    if (!kind.equals(candidate.kind) || id != null && !id.equals(candidate.id)) continue;
                    if (match != null) throw new HttpAgentException("Ambiguous " + type + " continuation");
                    match = candidate;
                }
                if (match != null) owner = match.owner;
                else if (id != null) owner = verifier.laneFor(chunk);
            }
        }
        Item open = lanes.get(owner);
        boolean first = open == null || !open.kind.equals(kind) || id != null && !id.equals(open.id);
        if (first) {
            if (id == null) throw new HttpAgentException("First " + type + " must have a " + idKey);
            if (kind.equals("TOOL_CALL") && !chunk.containsKey("toolCallName")) {
                throw new HttpAgentException("First TOOL_CALL_CHUNK must have a toolCallName");
            }
            close(owner);
            open = new Item(kind, idKey, id, owner, chunk);
            lanes.put(owner, open);
            emit.accept(open.start);
        } else {
            for (String key : List.of("role", "name", "toolCallName", "parentMessageId")) {
                if (chunk.containsKey(key) && !Objects.equals(chunk.get(key), open.start.get(key))) {
                    throw new HttpAgentException(key + " does not match the open stream's " + key);
                }
            }
        }
        if (chunk.containsKey("delta")) {
            var content = open.frame(kind.equals("TOOL_CALL") ? "_ARGS" : "_CONTENT");
            content.put("delta", chunk.get("delta"));
            for (String key : List.of("timestamp", "rawEvent", "metadata")) {
                if (chunk.containsKey(key)) content.put(key, chunk.get(key));
            }
            if (!open.pending.isEmpty()) {
                if (content.get("metadata") instanceof Map<?, ?> metadata) open.pending.putAll(metadata);
                content.put("metadata", new LinkedHashMap<>(open.pending));
                open.pending.clear();
            }
            emit.accept(content);
        } else if (!first && chunk.get("metadata") instanceof Map<?, ?> metadata) {
            // A metadata-only update must remain ordered relative to subsequent deltas.
            open.pending.putAll(metadata);
        }
    }

    private static final class Item {
        final String kind;
        final String idKey;
        final String id;
        final String owner;
        final Map<String, Object> start;
        final Map<Object, Object> pending = new LinkedHashMap<>();

        Item(String kind, String idKey, String id, String owner, Map<String, Object> chunk) {
            this.kind = kind;
            this.idKey = idKey;
            this.id = id;
            this.owner = owner;
            start = new LinkedHashMap<>(chunk);
            start.remove("delta");
            start.put("type", kind + "_START");
            if (kind.equals("TEXT_MESSAGE")) start.putIfAbsent("role", "assistant");
            if (kind.equals("REASONING_MESSAGE")) start.put("role", "reasoning");
        }

        Map<String, Object> frame(String suffix) {
            Map<String, Object> event = new LinkedHashMap<>();
            event.put("type", kind + suffix);
            event.put(idKey, id);
            if (owner != null) event.put("subagentRunId", owner);
            return event;
        }

        Map<String, Object> end() {
            var end = frame("_END");
            if (!pending.isEmpty()) end.put("metadata", pending);
            return end;
        }
    }
}
