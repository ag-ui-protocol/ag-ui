#include "core/json_depth.h"

#include <limits>
#include <utility>
#include <vector>

#include "core/error.h"

namespace agui {

void throwJsonNestingDepthExceeded(size_t maxDepth, const std::string& subject) {
    throw AGUI_ERROR(parse, ErrorCode::ParseJsonError,
                     subject + " exceeds maximum JSON nesting depth of " + std::to_string(maxDepth));
}

void throwJsonCopyBudgetExceeded(JsonCopyLimit limit, const std::string& subject) {
    if (limit == JsonCopyLimit::Bytes) {
        throw AGUI_ERROR(parse, ErrorCode::ParseJsonError, subject + ": " + kJsonCopySizeBudgetExceededMessage);
    }
    throw AGUI_ERROR(parse, ErrorCode::ParseJsonError,
                     subject + ": copy operations in this run exceed the budget of " +
                         std::to_string(kMaxCopiedJsonNodesPerRun) + " copied JSON nodes");
}

namespace {

// a + b, or SIZE_MAX when the sum does not fit.
size_t saturatingAdd(size_t a, size_t b) {
    return b > std::numeric_limits<size_t>::max() - a ? std::numeric_limits<size_t>::max() : a + b;
}

// What remains of a budget of @p limit after @p spent.
size_t remainingOf(size_t limit, size_t spent) {
    return spent >= limit ? 0 : limit - spent;
}

// Estimated serialized size of @p value itself, without its elements or
// members: the size of a scalar, or the brackets of a container.
size_t ownCopyBytes(const nlohmann::json& value) {
    switch (value.type()) {
        case nlohmann::json::value_t::string:
            return saturatingAdd(value.get_ref<const std::string&>().size(), 2);
        case nlohmann::json::value_t::binary:
            return saturatingAdd(value.get_binary().size(), 2);
        case nlohmann::json::value_t::number_integer:
        case nlohmann::json::value_t::number_unsigned:
        case nlohmann::json::value_t::number_float:
            return 8;
        case nlohmann::json::value_t::object:
        case nlohmann::json::value_t::array:
            return 2;
        default:  // null, boolean, discarded
            return 4;
    }
}

}  // namespace

JsonCopyCost measureJsonCopy(const nlohmann::json& value, const JsonCopyBudget& budget) {
    const size_t remainingNodes = remainingOf(kMaxCopiedJsonNodesPerRun, budget.nodes);
    const size_t remainingBytes = remainingOf(kMaxCopyBytes, budget.bytes);
    JsonCopyCost cost;

    // Counts one node of the copy and @p bytes of its size; false once the
    // copy is past what remains of either budget.
    const auto count = [&](size_t nodes, size_t bytes) {
        cost.nodes = saturatingAdd(cost.nodes, nodes);
        cost.bytes = saturatingAdd(cost.bytes, bytes);
        if (cost.nodes > remainingNodes) {
            cost.exceeded = JsonCopyLimit::Nodes;
        } else if (cost.bytes > remainingBytes) {
            cost.exceeded = JsonCopyLimit::Bytes;
        }
        return cost.exceeded == JsonCopyLimit::None;
    };

    // An explicit stack of the containers being walked, each with the next
    // element or member to visit. It holds one entry per level, not one per
    // element, so the walk allocates nothing in the size of a wide container.
    struct Frame {
        const nlohmann::json* container;
        nlohmann::json::const_iterator next;
    };
    std::vector<Frame> open;
    const auto visit = [&](const nlohmann::json& node) {
        if (!count(1, ownCopyBytes(node))) {
            return false;
        }
        if (node.is_structured()) {
            open.push_back({&node, node.cbegin()});
            if (open.size() > cost.depth) {
                cost.depth = open.size();
            }
        }
        return true;
    };

    if (!visit(value)) {
        return cost;
    }
    while (!open.empty()) {
        Frame& frame = open.back();
        if (frame.next == frame.container->cend()) {
            open.pop_back();
            continue;
        }
        const nlohmann::json::const_iterator member = frame.next++;
        // The separator of an element, or the key, quotes and colon of a member.
        const size_t entryBytes = frame.container->is_object() ? saturatingAdd(member.key().size(), 3) : 1;
        // visit() may grow `open`, which invalidates `frame`; it is not used after.
        if (!count(0, entryBytes) || !visit(member.value())) {
            return cost;
        }
    }
    return cost;
}

void chargeJsonCopy(JsonCopyBudget& budget, const JsonCopyCost& cost) {
    budget.nodes = saturatingAdd(budget.nodes, cost.nodes);
    budget.bytes = saturatingAdd(budget.bytes, cost.bytes);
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
