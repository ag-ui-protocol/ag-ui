#pragma once

#include <cstddef>
#include <optional>
#include <string>

#include <nlohmann/json.hpp>

namespace agui {

/// Default maximum JSON nesting depth of the documents the SDK keeps (agent
/// state, activity content). Matches HttpAgent::kDefaultMaxJsonDepth.
///
/// Copying, patching, serializing and destroying a document recurse once per
/// nesting level. In a Debug (-O0) build on a std::thread with default
/// attributes (512 KB of stack on macOS), the agent crashed at about 443
/// levels when measured, so the default stays well below a quarter of that.
constexpr size_t kDefaultJsonDepthLimit = 64;

/// Largest nesting depth limit a caller can configure. Measured the same way,
/// it leaves more than three times the observed crash depth as stack margin.
/// Matches HttpAgent::kMaxAllowedJsonDepth.
constexpr size_t kMaxJsonDepthLimit = 128;

// The depth limit applies to a VALUE the SDK keeps: the agent state or the
// content of an activity message. A value nested exactly maxDepth levels is
// accepted on every path (STATE_SNAPSHOT, STATE_DELTA result, ACTIVITY_SNAPSHOT,
// ACTIVITY_DELTA result); one level more is rejected with a Parse/ParseJsonError
// AgentError by enforceJsonNestingDepth.

/// Levels that an SSE event payload can need above the limit to carry a value
/// at the limit. A snapshot adds one level (the event object). A patch adds
/// three (the event object, the patch array and the operation) around a value
/// that is itself at least one level inside the document, because a patch
/// cannot replace the whole document: {"delta":[{"path":"/a","value":V}]}
/// with V at limit - 1 levels is limit + 2 levels deep.
constexpr size_t kEventEnvelopeDepth = 2;

/// Nesting depth limit for a whole SSE event payload when the values it carries
/// are limited to @p valueDepthLimit. The payload limit only keeps parsing
/// bounded; the value limit is checked where the value is applied.
constexpr size_t eventPayloadDepthLimit(size_t valueDepthLimit) {
    return valueDepthLimit + kEventEnvelopeDepth;
}

/**
 * @brief Nesting depth of a JSON value: 0 for a scalar, 1 for a container
 *        that holds only scalars, and so on.
 *
 * Measured with an explicit stack, so it is safe on any input depth.
 */
size_t jsonNestingDepth(const nlohmann::json& value);

/**
 * @brief Throws a Parse/ParseJsonError AgentError when @p value is nested
 *        deeper than @p maxDepth.
 *
 * @param subject Text that names the document in the error message.
 */
void enforceJsonNestingDepth(const nlohmann::json& value, size_t maxDepth, const std::string& subject);

/**
 * @brief Throws the Parse/ParseJsonError AgentError that
 *        enforceJsonNestingDepth throws for @p maxDepth and @p subject.
 */
[[noreturn]] void throwJsonNestingDepthExceeded(size_t maxDepth, const std::string& subject);

/**
 * @brief Throws a Validation/ValidationError AgentError when agent state that
 *        the caller or a subscriber supplies is nested deeper than @p maxDepth.
 *
 * Every point where such state enters an agent (the initial state, setState(),
 * a subscriber's state mutation) uses this one check, with the same limit that
 * state built from STATE_SNAPSHOT and STATE_DELTA events must meet.
 *
 * @param source Text that names where the state came from, for example
 *        "setState()". The message reads "Agent state from <source> exceeds
 *        maximum JSON nesting depth of <maxDepth>".
 */
void validateSuppliedStateDepth(const nlohmann::json& state, size_t maxDepth, const std::string& source);

/**
 * @brief Parses @p text and rejects it, without building it, when it is
 *        nested deeper than @p maxDepth. Malformed input throws
 *        nlohmann::json::parse_error as usual.
 */
nlohmann::json parseJsonWithDepthLimit(const std::string& text, size_t maxDepth, const std::string& subject);

/**
 * @brief Reads one string member of the top-level object in @p text without
 *        building the document.
 *
 * Use it to classify a document that is too deeply nested to parse. The scan
 * uses the iterative SAX parser and keeps no values, so it is safe on any
 * input depth.
 *
 * @return The value of @p key when @p text is well-formed JSON, its top level
 *         is an object, and the last @p key member of that object is a string.
 *         std::nullopt in all other cases.
 */
std::optional<std::string> topLevelStringMember(const std::string& text, const std::string& key);

}  // namespace agui
