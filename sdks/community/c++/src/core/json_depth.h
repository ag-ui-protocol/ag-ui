#pragma once

#include <cstddef>
#include <string>

#include <nlohmann/json.hpp>

namespace agui {

/// Default maximum JSON nesting depth for documents the SDK keeps (agent
/// state, activity content). Matches HttpAgent::kDefaultMaxJsonDepth.
constexpr size_t kDefaultJsonDepthLimit = 512;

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
 * @brief Parses @p text and rejects it, without building it, when it is
 *        nested deeper than @p maxDepth. Malformed input throws
 *        nlohmann::json::parse_error as usual.
 */
nlohmann::json parseJsonWithDepthLimit(const std::string& text, size_t maxDepth, const std::string& subject);

}  // namespace agui
