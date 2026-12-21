#pragma once

#include <map>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "core/error.h"
#include "core/event.h"
#include "core/session_types.h"
#include "core/subscriber.h"

namespace agui {

/**
 * @brief Apply module - Core event processing utilities
 * 
 * Provides helper functions for event processing and state management.
 * Works with EventHandler class for complete event processing pipeline.
 */
class ApplyModule {
public:
    // Helper functions for message management
    static Message* findMessageById(std::vector<Message>& messages, const MessageId& id);
    static const Message* findMessageById(const std::vector<Message>& messages, const MessageId& id);
    static Message* findLastAssistantMessage(std::vector<Message>& messages);
    
    // Helper functions for tool call management
    static const ToolCall* findToolCallById(const Message& message, const ToolCallId& id);
    
    // State management helpers

    /**
     * @brief Applies the JSON Patch (RFC 6902) @p patch to @p state.
     *
     * Results and errors are those of nlohmann::json::patch(), within limits
     * that keep a patch from a server from exhausting memory, the stack or the
     * CPU:
     * - A value that an operation writes (add, replace, copy, move) or tests
     *   may sit at most kMaxJsonDepthLimit levels below the root.
     * - Copies may write at most kMaxCopiedJsonNodesPerRun JSON nodes. Each
     *   call has a budget of its own; to share one across patches (for
     *   example, the patches of a run), use the overload with copiedNodes.
     * - A move takes its value out of "from" and does not copy it.
     *
     * An operation on a path inside a string, number or boolean fails, and
     * so does a remove inside null.
     *
     * @throws AgentError (State, StatePatchFailed) when the patch cannot be
     *         applied. @p state is then unchanged.
     */
    static void applyJsonPatch(nlohmann::json& state, const nlohmann::json& patch);

    /**
     * @brief As applyJsonPatch(state, patch), with the JSON nodes that copies
     *        write added to @p copiedNodes, which the caller keeps across
     *        patches.
     *
     * A copy that would take @p copiedNodes past kMaxCopiedJsonNodesPerRun
     * fails its patch, and @p copiedNodes stays past it, so every later copy
     * fails too until the caller sets it back to 0 (for example, when it
     * starts a run). The nodes of copies made before a failure stay counted.
     */
    static void applyJsonPatch(nlohmann::json& state, const nlohmann::json& patch, size_t& copiedNodes);

    static bool validateState(const nlohmann::json& state);
    
    // Message creation helpers
    static Message createAssistantMessage(const MessageId& id);
    static Message createToolMessage(const ToolCallId& toolCallId, const std::string& content);
};

}  // namespace agui
