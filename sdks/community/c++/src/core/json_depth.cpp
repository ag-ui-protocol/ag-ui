#include "core/json_depth.h"

#include <utility>
#include <vector>

#include "core/error.h"

namespace agui {

void throwJsonNestingDepthExceeded(size_t maxDepth, const std::string& subject) {
    throw AGUI_ERROR(parse, ErrorCode::ParseJsonError,
                     subject + " exceeds maximum JSON nesting depth of " + std::to_string(maxDepth));
}

namespace {

// SAX handler for topLevelStringMember. It keeps only a depth counter and the
// current value of the wanted member, never the document. The parameter types
// are templates so the handler fits every nlohmann_json SAX interface version.
class TopLevelMemberScanner {
public:
    explicit TopLevelMemberScanner(const std::string& key) : m_key(key) {}

    const std::optional<std::string>& result() const { return m_value; }
    bool topLevelIsObject() const { return m_topLevelIsObject; }

    bool null() { return onValue(nullptr); }
    bool boolean(bool) { return onValue(nullptr); }
    template <typename T>
    bool number_integer(T) { return onValue(nullptr); }
    template <typename T>
    bool number_unsigned(T) { return onValue(nullptr); }
    template <typename T, typename S>
    bool number_float(T, const S&) { return onValue(nullptr); }
    template <typename S>
    bool string(S& value) { return onValue(&value); }
    template <typename B>
    bool binary(B&) { return onValue(nullptr); }

    bool start_object(std::size_t) {
        if (m_depth == 0) {
            m_topLevelIsObject = true;
        } else {
            onValue(nullptr);
        }
        ++m_depth;
        return true;
    }
    bool end_object() {
        --m_depth;
        return true;
    }
    bool start_array(std::size_t) {
        onValue(nullptr);
        ++m_depth;
        return true;
    }
    bool end_array() {
        --m_depth;
        return true;
    }
    template <typename S>
    bool key(S& name) {
        m_atWantedMember = m_depth == 1 && name == m_key;
        return true;
    }
    template <typename E>
    bool parse_error(std::size_t, const std::string&, const E&) {
        return false;
    }

private:
    // Records a value that opens at the current depth. Only a value of the
    // wanted member of the top-level object matters; the last one wins, as
    // in a parsed document.
    template <typename S>
    bool onValue(const S* stringValue) {
        if (m_depth == 1 && m_atWantedMember) {
            if (stringValue != nullptr) {
                m_value = std::string(*stringValue);
            } else {
                m_value.reset();
            }
            m_atWantedMember = false;
        }
        return true;
    }
    bool onValue(std::nullptr_t) { return onValue<std::string>(nullptr); }

    const std::string& m_key;
    std::size_t m_depth = 0;
    bool m_topLevelIsObject = false;
    bool m_atWantedMember = false;
    std::optional<std::string> m_value;
};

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
    if (exceedsJsonDepthLimit(jsonNestingDepth(value), maxDepth)) {
        throwJsonNestingDepthExceeded(maxDepth, subject);
    }
}

void validateSuppliedStateDepth(const nlohmann::json& state, size_t maxDepth, const std::string& source) {
    if (exceedsJsonDepthLimit(jsonNestingDepth(state), maxDepth)) {
        throw AGUI_ERROR(validation, ErrorCode::ValidationError,
                         "Agent state from " + source + " exceeds maximum JSON nesting depth of " +
                             std::to_string(maxDepth));
    }
}

nlohmann::json parseJsonWithDepthLimit(const std::string& text, size_t maxDepth, const std::string& subject) {
    // The callback sees the number of containers already open around the one
    // about to open (0 for the top-level value), so the result would be nested
    // at least depth + 1 levels.
    struct DepthLimitExceeded {};
    const nlohmann::json::parser_callback_t depthGuard =
        [maxDepth](int depth, nlohmann::json::parse_event_t event, nlohmann::json&) {
            if ((event == nlohmann::json::parse_event_t::object_start ||
                 event == nlohmann::json::parse_event_t::array_start) &&
                exceedsJsonDepthLimit(static_cast<size_t>(depth) + 1, maxDepth)) {
                throw DepthLimitExceeded{};
            }
            return true;
        };

    try {
        return nlohmann::json::parse(text, depthGuard);
    } catch (const DepthLimitExceeded&) {
        throwJsonNestingDepthExceeded(maxDepth, subject);
    }
}

std::optional<std::string> topLevelStringMember(const std::string& text, const std::string& key) {
    TopLevelMemberScanner scanner(key);
    if (!nlohmann::json::sax_parse(text, &scanner) || !scanner.topLevelIsObject()) {
        return std::nullopt;
    }
    return scanner.result();
}

}  // namespace agui
