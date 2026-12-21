#include "core/json_depth.h"

#include <utility>
#include <vector>

#include "core/error.h"

namespace agui {

void throwJsonNestingDepthExceeded(size_t maxDepth, const std::string& subject) {
    throw AGUI_ERROR(parse, ErrorCode::ParseJsonError,
                     subject + " exceeds maximum JSON nesting depth of " + std::to_string(maxDepth));
}

void throwJsonCopyBudgetExceeded(const std::string& subject) {
    throw AGUI_ERROR(parse, ErrorCode::ParseJsonError,
                     subject + ": copy operations in this run exceed the budget of " +
                         std::to_string(kMaxCopiedJsonNodesPerRun) + " copied JSON nodes");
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

// SAX handler for parseJsonWithDepthLimit. It counts the containers open
// around the current position and stops the scan at the first one past the
// limit, before any of its contents is read. It keeps no values, so the scan
// takes time linear in the text on any input depth. Like TopLevelMemberScanner,
// it takes template parameter types to fit every nlohmann_json SAX interface.
class DepthLimitScanner {
public:
    explicit DepthLimitScanner(std::size_t maxDepth) : m_maxDepth(maxDepth) {}

    bool exceeded() const { return m_exceeded; }

    bool null() { return true; }
    bool boolean(bool) { return true; }
    template <typename T>
    bool number_integer(T) { return true; }
    template <typename T>
    bool number_unsigned(T) { return true; }
    template <typename T, typename S>
    bool number_float(T, const S&) { return true; }
    template <typename S>
    bool string(S&) { return true; }
    template <typename B>
    bool binary(B&) { return true; }

    bool start_object(std::size_t) { return open(); }
    bool end_object() { return close(); }
    bool start_array(std::size_t) { return open(); }
    bool end_array() { return close(); }
    template <typename S>
    bool key(S&) { return true; }
    // Stops the scan; the parse that follows reports the error.
    template <typename E>
    bool parse_error(std::size_t, const std::string&, const E&) {
        return false;
    }

private:
    bool open() {
        ++m_depth;
        if (exceedsJsonDepthLimit(m_depth, m_maxDepth)) {
            m_exceeded = true;
            return false;
        }
        return true;
    }
    bool close() {
        --m_depth;
        return true;
    }

    std::size_t m_maxDepth;
    std::size_t m_depth = 0;
    bool m_exceeded = false;
};

}  // namespace

JsonShape jsonShape(const nlohmann::json& value) {
    JsonShape shape;
    std::vector<std::pair<const nlohmann::json*, size_t>> pending;
    pending.emplace_back(&value, 0);
    while (!pending.empty()) {
        const auto [node, parentDepth] = pending.back();
        pending.pop_back();
        ++shape.nodes;
        if (!node->is_structured()) {
            continue;
        }
        const size_t depth = parentDepth + 1;
        if (depth > shape.depth) {
            shape.depth = depth;
        }
        for (const auto& child : *node) {
            pending.emplace_back(&child, depth);
        }
    }
    return shape;
}

size_t jsonNestingDepth(const nlohmann::json& value) {
    return jsonShape(value).depth;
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

void enforceJsonTextNestingDepth(const std::string& text, size_t maxDepth, const std::string& subject) {
    DepthLimitScanner scanner(maxDepth);
    if (!nlohmann::json::sax_parse(text, &scanner) && scanner.exceeded()) {
        throwJsonNestingDepthExceeded(maxDepth, subject);
    }
}

nlohmann::json parseJsonWithDepthLimit(const std::string& text, size_t maxDepth, const std::string& subject) {
    // A depth scan, then a plain parse. A parser_callback_t could check the
    // depth while the document is built, but it makes nlohmann_json use its
    // callback DOM parser, which searches the whole parent container for a
    // discarded value each time a child object closes: quadratic in the number
    // of siblings, and this runs on every SSE event. Both passes here are
    // linear. The scan stops at the first container past the limit, so a
    // document too deep to keep is never built; malformed text before that
    // point stops the scan too, and the parse then throws its parse_error.
    enforceJsonTextNestingDepth(text, maxDepth, subject);
    return nlohmann::json::parse(text);
}

std::optional<std::string> topLevelStringMember(const std::string& text, const std::string& key) {
    TopLevelMemberScanner scanner(key);
    if (!nlohmann::json::sax_parse(text, &scanner) || !scanner.topLevelIsObject()) {
        return std::nullopt;
    }
    return scanner.result();
}

}  // namespace agui
