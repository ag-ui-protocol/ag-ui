#include "apply.h"

#include <algorithm>
#include <cstddef>
#include <stdexcept>
#include <utility>

#include "core/json_depth.h"
#include "core/logger.h"

namespace agui {

namespace {

using JsonPointer = nlohmann::json::json_pointer;

// Levels from the root of the document to the value that `path` names: one
// per reference token. "" (the root) is 0; "/" (the member "" of the root) is 1.
size_t pointerLevels(const std::string& path) {
    return static_cast<size_t>(std::count(path.begin(), path.end(), '/'));
}

// The member `name` of a patch operation. Throws the complaint of
// nlohmann::json::patch() when it is missing or, if `mustBeString`, not a
// string. `opName` is empty for the "op" member itself.
const nlohmann::json& operationMember(const nlohmann::json& operation, const std::string& opName,
                                      const std::string& name, bool mustBeString) {
    const std::string subject = opName.empty() ? "operation" : "operation '" + opName + "'";
    const auto member = operation.find(name);
    if (member == operation.end()) {
        throw std::invalid_argument(subject + " must have member '" + name + "'");
    }
    if (mustBeString && !member->is_string()) {
        throw std::invalid_argument(subject + " must have string member '" + name + "'");
    }
    return *member;
}

// The index of the element of `array` that the reference token `token` names.
// at() throws nlohmann's own error when the token is not an index of an
// element; once it resolves, the token is a decimal number below the size.
size_t elementIndex(const nlohmann::json& array, const std::string& token) {
    static_cast<void>(array.at(JsonPointer() / token));
    return static_cast<size_t>(std::stoull(token));
}

// Takes the value at `path` out of `document` and returns it, moved rather
// than copied. Throws when `path` is the root or names no value.
nlohmann::json takeValueAt(nlohmann::json& document, JsonPointer path) {
    const std::string last = path.back();  // throws for the root, which has no parent
    nlohmann::json& parent = document.at(path.parent_pointer());
    // at() throws nlohmann's own error when `last` names no value in `parent`.
    nlohmann::json value = std::move(parent.at(JsonPointer() / last));
    if (parent.is_object()) {
        parent.erase(last);
    } else {
        parent.erase(elementIndex(parent, last));
    }
    return value;
}

// Adds `value` at `path`: at the root it replaces the document, in an object
// it sets the member, and in an array it inserts the element ("-" appends).
// The parent must exist. Throws when it does not, when it cannot hold
// members, or when the index is out of range.
void addValueAt(nlohmann::json& document, JsonPointer path, nlohmann::json value) {
    if (path.empty()) {
        document = std::move(value);
        return;
    }
    const std::string last = path.back();
    nlohmann::json& parent = document.at(path.parent_pointer());
    if (parent.is_null() || parent.is_object()) {
        // As in nlohmann::json::patch(), null takes the member and becomes an object.
        parent[last] = std::move(value);
    } else if (parent.is_array()) {
        if (last == "-" || last == std::to_string(parent.size())) {
            parent.push_back(std::move(value));
        } else {
            const auto index = static_cast<std::ptrdiff_t>(elementIndex(parent, last));
            parent.insert(parent.begin() + index, std::move(value));
        }
    } else {
        // nlohmann::json::patch() asserts here, which aborts a debug build.
        throw std::invalid_argument("cannot add at '" + path.to_string() + "': its parent is a " +
                                    parent.type_name() + ", not an object or array");
    }
}

// Applies the operations of `patch` to `document` in turn, with the results
// and errors of nlohmann::json::patch() (RFC 6902) and the limits that
// ApplyModule::applyJsonPatch documents. Copies are charged to `copyBudget`.
void applyPatchOperations(nlohmann::json& document, const nlohmann::json& patch, JsonCopyBudget& copyBudget) {
    if (!patch.is_array()) {
        throw std::invalid_argument("JSON patch must be an array of objects");
    }
    for (const auto& operation : patch) {
        if (!operation.is_object()) {
            throw std::invalid_argument("JSON patch must be an array of objects");
        }
        const auto op = operationMember(operation, "", "op", true).get<std::string>();
        const auto pathText = operationMember(operation, op, "path", true).get<std::string>();
        const JsonPointer path(pathText);
        const size_t levels = pointerLevels(pathText);

        // A value written or tested at `path` sits `levels` below the root.
        // Measured with an explicit stack, before it is copied or compared:
        // both recurse once per level.
        const auto checkDepthLimit = [&](size_t valueDepth) {
            if (exceedsJsonDepthLimit(levels + valueDepth, kMaxJsonDepthLimit)) {
                throw std::length_error("operation '" + op + "' at '" + pathText +
                                        "' exceeds maximum JSON nesting depth of " +
                                        std::to_string(kMaxJsonDepthLimit));
            }
        };
        const auto measureWithinDepthLimit = [&](const nlohmann::json& value) {
            checkDepthLimit(jsonNestingDepth(value));
        };

        if (op == "add") {
            const auto& value = operationMember(operation, op, "value", false);
            measureWithinDepthLimit(value);
            addValueAt(document, path, value);
        } else if (op == "remove") {
            takeValueAt(document, path);
        } else if (op == "replace") {
            const auto& value = operationMember(operation, op, "value", false);
            nlohmann::json& target = document.at(path);
            measureWithinDepthLimit(value);
            target = value;
        } else if (op == "move") {
            const auto fromText = operationMember(operation, op, "from", true).get<std::string>();
            // The value is taken out of "from", not copied. Where "path" is no
            // deeper than "from", it cannot nest deeper than it did there, so
            // it is measured only when "path" is deeper.
            nlohmann::json value = takeValueAt(document, JsonPointer(fromText));
            if (levels > pointerLevels(fromText)) {
                measureWithinDepthLimit(value);
            }
            addValueAt(document, path, std::move(value));
        } else if (op == "copy") {
            const auto fromText = operationMember(operation, op, "from", true).get<std::string>();
            const nlohmann::json& source = document.at(JsonPointer(fromText));
            // A copy can double the document, so it is measured and charged
            // before it is made, and a copy past the budget is never made. The
            // walk stops once it is past what remains of the budget.
            const JsonCopyCost cost = measureJsonCopy(source, copyBudget);
            if (cost.exceeded != JsonCopyLimit::None) {
                chargeJsonCopy(copyBudget, cost);
                if (cost.exceeded == JsonCopyLimit::Bytes) {
                    throw std::length_error(kJsonCopySizeBudgetExceededMessage);
                }
                throw std::length_error("copy operations exceed the budget of " +
                                        std::to_string(kMaxCopiedJsonNodesPerRun) + " copied JSON nodes");
            }
            checkDepthLimit(cost.depth);
            chargeJsonCopy(copyBudget, cost);
            addValueAt(document, path, source);
        } else if (op == "test") {
            const auto& value = operationMember(operation, op, "value", false);
            measureWithinDepthLimit(value);
            bool equal = false;
            try {
                equal = document.at(path) == value;
            } catch (const nlohmann::json::out_of_range&) {
                // A missing value fails the test, as in nlohmann::json::patch().
            }
            if (!equal) {
                throw std::runtime_error("unsuccessful: " + operation.dump());
            }
        } else {
            throw std::invalid_argument("operation value '" + op + "' is invalid");
        }
    }
}

}  // namespace

Message* ApplyModule::findMessageById(std::vector<Message>& messages, const MessageId& id) {
    for (auto& msg : messages) {
        if (msg.id() == id) {
            return &msg;
        }
    }
    return nullptr;
}

const Message* ApplyModule::findMessageById(const std::vector<Message>& messages, const MessageId& id) {
    for (const auto& msg : messages) {
        if (msg.id() == id) {
            return &msg;
        }
    }
    return nullptr;
}

Message* ApplyModule::findLastAssistantMessage(std::vector<Message>& messages) {
    for (auto it = messages.rbegin(); it != messages.rend(); ++it) {
        if (it->role() == MessageRole::Assistant) {
            return &(*it);
        }
    }
    return nullptr;
}

const ToolCall* ApplyModule::findToolCallById(const Message& message, const ToolCallId& id) {
    const auto& toolCalls = message.toolCalls();
    for (const auto& tc : toolCalls) {
        if (tc.id == id) {
            return &tc;
        }
    }
    return nullptr;
}

void ApplyModule::applyJsonPatch(nlohmann::json& state, const nlohmann::json& patch) {
    JsonCopyBudget copyBudget;
    applyJsonPatch(state, patch, copyBudget);
}

void ApplyModule::applyJsonPatch(nlohmann::json& state, const nlohmann::json& patch, JsonCopyBudget& copyBudget) {
    try {
        // The patch is applied to one copy of the state, which replaces the
        // state only when every operation succeeds.
        nlohmann::json result = state;
        applyPatchOperations(result, patch, copyBudget);
        state = std::move(result);
    } catch (const std::exception& e) {
        Logger::errorf("Failed to apply JSON patch: ", e.what());
        throw AgentError(ErrorType::State, ErrorCode::StatePatchFailed,
                        "Failed to apply JSON patch: " + std::string(e.what()));
    }
}

bool ApplyModule::validateState(const nlohmann::json& stateObj) {
    // State must be a JSON object, null is not allowed
    return stateObj.is_object();
}

Message ApplyModule::createAssistantMessage(const MessageId& id) {
    // Use the provided ID instead of generating a new one
    // This ensures TEXT_MESSAGE_START/CONTENT/END events share the same message ID
    return Message::createWithId(id, MessageRole::Assistant, "");
}

Message ApplyModule::createToolMessage(const ToolCallId& toolCallId, const std::string& content) {
    return Message::create(MessageRole::Tool, content, "", toolCallId);
}

}  // namespace agui
