package com.agui.community.client;

import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Per-subscription ordering state. Keeps identifiers and ownership, never message bodies or state. */
final class RunVerifier {
    private enum Phase { INITIAL, ACTIVE, FINISHED, ERROR }
    private Phase phase = Phase.INITIAL;
    private Run run;

    void accept(Map<String, Object> frame) {
        String type = (String) frame.get("type");
        if (type.equals("RUN_STARTED")) {
            if (phase == Phase.ACTIVE) throw new HttpAgentException("Cannot send 'RUN_STARTED' while a run is still active");
            run = new Run();
            phase = Phase.ACTIVE;
        } else if (type.equals("RUN_ERROR") && phase != Phase.ERROR) {
            // A producer error abandons all entities. The transport may carry a new run.
            run = null;
            phase = Phase.ERROR;
        } else if (phase == Phase.INITIAL) {
            throw new HttpAgentException("First event must be 'RUN_STARTED' or 'RUN_ERROR'");
        } else if (phase != Phase.ACTIVE) {
            throw new HttpAgentException("The run has already finished with 'RUN_" + phase + "'");
        } else if (type.equals("RUN_FINISHED")) {
            run.finish();
            run = null;
            phase = Phase.FINISHED;
        } else {
            run.accept(type, frame);
        }
    }

    // Resolve the lane for closing shorthand streams without rewriting the delivered event.
    String laneFor(Map<String, Object> frame) {
        String tag = (String) frame.get("subagentRunId");
        if (tag != null || run == null) return tag;
        return switch ((String) frame.get("type")) {
            case "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END" -> run.text.owners.get(frame.get("messageId"));
            case "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END" ->
                    run.reasoning.owners.get(frame.get("messageId"));
            case "REASONING_END" -> run.spans.owners.get(frame.get("messageId"));
            case "TOOL_CALL_ARGS", "TOOL_CALL_END" -> run.calls.owners.get(frame.get("toolCallId"));
            case "TOOL_CALL_START", "TOOL_CALL_CHUNK" -> run.text.owners.get(frame.get("parentMessageId"));
            default -> null;
        };
    }

    void endOfStream() {
        if (phase == Phase.ACTIVE || phase == Phase.INITIAL) {
            throw new HttpAgentException("Stream truncated without a terminal event");
        }
    }

    private record Step(String name, String owner) {}

    private static final class Run {
        private final Set<Step> steps = new HashSet<>();
        private final Set<String> active = new HashSet<>();
        private final Set<String> seen = new HashSet<>();
        private final Items text = new Items("text message");
        private final Items calls = new Items("tool call");
        private final Items reasoning = new Items("reasoning message");
        private final Items spans = new Items("reasoning span");
        private final Map<String, String> activities = new HashMap<>();

        void accept(String type, Map<String, Object> frame) {
            String owner = (String) frame.get("subagentRunId");
            String message = (String) frame.get("messageId");
            String call = (String) frame.get("toolCallId");
            switch (type) {
                case "SUBAGENT_STARTED" -> {
                    if (!seen.add(owner)) throw new HttpAgentException("Duplicate subagent " + owner);
                    if (frame.containsKey("parentSubagentRunId") && !active.contains(frame.get("parentSubagentRunId"))) {
                        throw new HttpAgentException("Inactive parent for subagent " + owner);
                    }
                    active.add(owner);
                }
                case "SUBAGENT_FINISHED", "SUBAGENT_ERROR" -> {
                    if (!active.remove(owner)) throw new HttpAgentException("Unknown subagent " + owner);
                }
                case "STEP_STARTED" -> {
                    var step = new Step((String) frame.get("stepName"), owner);
                    if (!steps.add(step)) throw new HttpAgentException("Step already open: " + step.name());
                }
                case "STEP_FINISHED" -> {
                    var step = new Step((String) frame.get("stepName"), owner);
                    if (!steps.remove(step)) throw new HttpAgentException("Closing step that was not started: " + step.name());
                }
                case "TEXT_MESSAGE_START" -> text.start(message, owner);
                case "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END" -> text.advance(message, owner, type.endsWith("_END"));
                case "TOOL_CALL_START" -> {
                    String parent = (String) frame.get("parentMessageId");
                    checkOwner(text.owners, parent, owner);
                    calls.start(call, owner != null ? owner : text.owners.get(parent));
                }
                case "TOOL_CALL_ARGS", "TOOL_CALL_END" -> calls.advance(call, owner, type.endsWith("_END"));
                case "REASONING_START" -> spans.start(message, owner);
                case "REASONING_END" -> spans.advance(message, owner, true);
                case "REASONING_MESSAGE_START" -> reasoning.start(message, owner);
                case "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END" ->
                        reasoning.advance(message, owner, type.endsWith("_END"));
                case "ACTIVITY_SNAPSHOT" -> {
                    if (Boolean.FALSE.equals(frame.get("replace")) && activities.containsKey(message)) {
                        checkOwner(activities, message, owner);
                    } else {
                        // Replacement reassigns ownership, even to the untagged parent.
                        activities.put(message, owner);
                    }
                }
                case "ACTIVITY_DELTA" -> checkOwner(activities, message, owner);
                default -> { }
            }
        }

        void finish() {
            if (!active.isEmpty()) throw new HttpAgentException("Active subagents: " + active);
            if (!steps.isEmpty()) throw new HttpAgentException("Active steps: " + steps);
            text.finish();
            calls.finish();
            reasoning.finish();
            spans.finish();
        }
    }

    private static void checkOwner(Map<String, String> owners, String id, String owner) {
        if (owner != null && owners.containsKey(id) && !Objects.equals(owner, owners.get(id))) {
            throw new HttpAgentException("subagentRunId does not match the opener for " + id);
        }
    }

    private static final class Items {
        private final String kind;
        private final Map<String, String> owners = new HashMap<>();
        private final Set<String> open = new HashSet<>();

        Items(String kind) {
            this.kind = kind;
        }

        void start(String id, String owner) {
            if (!open.add(id)) throw new HttpAgentException("Already open " + kind + ": " + id);
            if (owners.containsKey(id) && !Objects.equals(owner, owners.get(id))) {
                throw new HttpAgentException("Reopened " + kind + " does not match its owner: " + id);
            }
            owners.put(id, owner);
        }

        void advance(String id, String owner, boolean end) {
            if (!open.contains(id)) throw new HttpAgentException("No active " + kind + " found with ID '" + id + "'");
            checkOwner(owners, id, owner);
            if (end) open.remove(id);
        }

        void finish() {
            if (!open.isEmpty()) throw new HttpAgentException("Cannot send 'RUN_FINISHED' while " + kind + "s are still active");
        }
    }
}
