#include "core/json_depth.h"

#include <utility>
#include <vector>

#include "core/error.h"

namespace agui {

namespace {

[[noreturn]] void throwDepthExceeded(size_t maxDepth, const std::string& subject) {
    throw AGUI_ERROR(parse, ErrorCode::ParseJsonError,
                     subject + " exceeds maximum JSON nesting depth of " + std::to_string(maxDepth));
}

}  // namespace

size_t jsonNestingDepth(const nlohmann::json& value) {
    size_t maxDepth = 0;
    std::vector<std::pair<const nlohmann::json*, size_t>> pending;
    pending.emplace_back(&value, 0);
    while (!pending.empty()) {
        const auto [node, parentDepth] = pending.back();
        pending.pop_back();
        if (!node->is_structured()) {
            continue;
        }
        const size_t depth = parentDepth + 1;
        if (depth > maxDepth) {
            maxDepth = depth;
        }
        for (const auto& child : *node) {
            pending.emplace_back(&child, depth);
        }
    }
    return maxDepth;
}

void enforceJsonNestingDepth(const nlohmann::json& value, size_t maxDepth, const std::string& subject) {
    if (jsonNestingDepth(value) > maxDepth) {
        throwDepthExceeded(maxDepth, subject);
    }
}

nlohmann::json parseJsonWithDepthLimit(const std::string& text, size_t maxDepth, const std::string& subject) {
    // The callback sees the depth of the container about to open (0 for the
    // top-level value), so `depth >= maxDepth` means the result would be
    // nested deeper than maxDepth.
    struct DepthLimitExceeded {};
    const nlohmann::json::parser_callback_t depthGuard =
        [maxDepth](int depth, nlohmann::json::parse_event_t event, nlohmann::json&) {
            if ((event == nlohmann::json::parse_event_t::object_start ||
                 event == nlohmann::json::parse_event_t::array_start) &&
                static_cast<size_t>(depth) >= maxDepth) {
                throw DepthLimitExceeded{};
            }
            return true;
        };

    try {
        return nlohmann::json::parse(text, depthGuard);
    } catch (const DepthLimitExceeded&) {
        throwDepthExceeded(maxDepth, subject);
    }
}

}  // namespace agui
