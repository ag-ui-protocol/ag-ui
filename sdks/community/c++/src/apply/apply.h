#pragma once

#include <map>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "core/error.h"
#include "core/event.h"
#include "core/json_depth.h"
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
     * - Copies may write at most kMaxCopiedJsonNodesPerRun JSON nodes and
     *   kMaxCopyBytes bytes of estimated serialized size (see
     *   measureJsonCopy()). Each copy is charged before it is made. Each call
     *   has a budget of its own, so a caller that applies the patches of a
     *   run one call at a time gives each patch a full budget; to share one
     *   across patches (for example, the patches of a run), use the overload
     *   with a JsonCopyBudget.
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
     * @brief As applyJsonPatch(state, patch), with what copies write charged
     *        to @p copyBudget, which the caller keeps across patches.
     *
     * A copy that would take @p copyBudget past kMaxCopiedJsonNodesPerRun or
     * kMaxCopyBytes is not made and fails its patch, and @p copyBudget stays
     * past that limit, so every later copy fails too until the caller resets
     * it to JsonCopyBudget{} (for example, when it starts a run). The counts
     * saturate, so they never wrap back below a limit. Copies made before a
     * failure stay charged.
     */
    static void applyJsonPatch(nlohmann::json& state, const nlohmann::json& patch, JsonCopyBudget& copyBudget);

    static bool validateState(const nlohmann::json& state);
    
    // Message creation helpers
    static Message createAssistantMessage(const MessageId& id);
    static Message createToolMessage(const ToolCallId& toolCallId, const std::string& content);
};

}  // namespace agui
