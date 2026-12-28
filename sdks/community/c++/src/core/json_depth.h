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
/// Matches HttpAgent::kMaxAllowedJsonDepth. ApplyModule::applyJsonPatch,
/// which has no configured limit, applies this one.
constexpr size_t kMaxJsonDepthLimit = 128;

/// Largest number of JSON nodes (values of any kind: objects, arrays and
/// scalars) that copy operations may write in one run, STATE_DELTA and
/// ACTIVITY_DELTA patches together. A patch whose copies go past it is
/// rejected with a Parse/ParseJsonError AgentError.
///
/// A copy can double a document while it adds a single level of nesting, so
/// the depth limit alone lets a patch of a few hundred bytes build billions of
/// nodes. One SSE event, at most SseParser::kMaxBufferSize (10 MB), carries on
/// the order of a million nodes; the budget lets the copies of a run write
/// about as much again. A node can be a string of any length, so this budget
/// alone does not bound memory: kMaxCopyBytes does. Both start over only when
/// the client starts a run (HttpAgent::runAgent()), never on an event from the
/// server, which can send RUN_STARTED at will. ApplyModule::applyJsonPatch
/// applies both budgets to each call, or to the calls that share a
/// JsonCopyBudget, and fails with State/StatePatchFailed.
constexpr size_t kMaxCopiedJsonNodesPerRun = 1000000;

/// Largest estimated serialized size, in bytes, of the values that copy
/// operations may write in one run (16 MiB), STATE_DELTA and ACTIVITY_DELTA
/// patches together. It resets under the same rule as
/// kMaxCopiedJsonNodesPerRun. Without it, copies of one large string, one node
/// each, let a delta of a few kilobytes build gigabytes of state. The size of
/// a copy is estimated by measureJsonCopy().
constexpr size_t kMaxCopyBytes = 16777216;

/// What the copy operations of a run have spent of the two copy budgets. A
/// value-initialized budget is a new one.
struct JsonCopyBudget {
    size_t nodes = 0;  ///< JSON nodes copies wrote, against kMaxCopiedJsonNodesPerRun
    size_t bytes = 0;  ///< estimated serialized bytes copies wrote, against kMaxCopyBytes
};

/// The copy budget that a copy would take past, if any.
enum class JsonCopyLimit {
    None,   ///< the copy fits in both budgets
    Nodes,  ///< kMaxCopiedJsonNodesPerRun
    Bytes,  ///< kMaxCopyBytes
};

/// The cost of one copy, as measureJsonCopy() measures it.
struct JsonCopyCost {
    size_t depth = 0;  ///< as jsonNestingDepth(); exact only when exceeded is None
    size_t nodes = 0;  ///< nodes counted; when exceeded is not None, past what remained
    size_t bytes = 0;  ///< bytes counted; when exceeded is not None, maybe past what remained
    JsonCopyLimit exceeded = JsonCopyLimit::None;
};

/**
 * @brief Measures what a copy of @p value costs against what remains of
 *        @p budget, without copying it.
 *
 * The size is the estimated serialized size of @p value:
 * - a string: its UTF-8 byte length + 2;
 * - a number: 8;
 * - true, false and null: 4 each;
 * - an array: 2 + the sum of its elements' costs + 1 per element;
 * - an object: 2 + the sum over its members of (key UTF-8 length + 3 + value cost).
 *
 * The walk stops as soon as the nodes or the bytes counted exceed what remains
 * of the budget, so it never walks a value much larger than the budget. It
 * uses an explicit stack, so it is safe on any input depth.
 */
JsonCopyCost measureJsonCopy(const nlohmann::json& value, const JsonCopyBudget& budget);

/**
 * @brief Adds @p cost to @p budget. The counts saturate at SIZE_MAX instead of
 *        wrapping, so a budget that is spent stays spent.
 */
void chargeJsonCopy(JsonCopyBudget& budget, const JsonCopyCost& cost);

/// Error text for a patch whose copies go past kMaxCopyBytes. It names only
/// the limit and holds no data from the document.
constexpr const char* kJsonCopySizeBudgetExceededMessage = "JSON Patch copy size budget exceeded";

// The depth limit applies to a VALUE the SDK keeps: the agent state or the
// content of an activity message. A value nested exactly maxDepth levels is
// accepted on every path; one level more is rejected (exceedsJsonDepthLimit).
// A value from an SSE event (STATE_SNAPSHOT, STATE_DELTA result,
// ACTIVITY_SNAPSHOT, ACTIVITY_DELTA result, activity content in
// MESSAGES_SNAPSHOT) is rejected with a Parse/ParseJsonError AgentError,
// however deep the event around it. State that the caller or a subscriber
// supplies (withInitialState(), setState(), a subscriber mutation) is rejected
// with a Validation/ValidationError AgentError (validateSuppliedStateDepth).
// The rest of an event is bounded only by kEventPayloadDepthLimit.

/// The one depth rule. True when a value nested @p depth levels is past
/// @p maxDepth. Every depth check in the SDK, including the parse-time bound,
/// uses this predicate.
constexpr bool exceedsJsonDepthLimit(size_t depth, size_t maxDepth) {
    return depth > maxDepth;
}

/// Levels of an SSE event payload around the deepest value the SDK keeps. A
/// snapshot adds one level (the event object). A patch adds three (the event
/// object, the patch array and the operation), and a patch can replace the
/// whole document, because the path "/" names the root. A server may echo the
/// run input in RUN_STARTED, and the content of an activity message there sits
/// four levels deep: inside the event object, "input", "messages" and the
/// message object.
constexpr size_t kEventEnvelopeDepth = 4;

/// Nesting depth limit for a whole SSE event payload. It only keeps parsing
/// and the recursive walks after it (copies, serialization) within the stack,
/// so it is fixed rather than derived from the configured limit: a payload may
/// carry a value at the largest configurable limit inside the deepest envelope,
/// and a low configured limit must not reject an ordinary event (a
/// MESSAGES_SNAPSHOT with a tool call is six levels deep). The configured
/// limit is checked on the values the SDK keeps, where they are applied.
constexpr size_t kEventPayloadDepthLimit = kMaxJsonDepthLimit + kEventEnvelopeDepth;

/**
 * @brief Nesting depth of a JSON value: 0 for a scalar, 1 for a container
 *        that holds only scalars, and so on.
 *
 * Measured with an explicit stack, so it is safe on any input depth.
 */
size_t jsonNestingDepth(const nlohmann::json& value);

/// Nesting depth and size of a JSON value.
struct JsonShape {
    size_t depth = 0;  ///< as jsonNestingDepth()
    size_t nodes = 0;  ///< values of any kind in it, itself included
};

/**
 * @brief Nesting depth and number of nodes of @p value, measured in one walk
 *        with an explicit stack, so it is safe on any input depth.
 */
JsonShape jsonShape(const nlohmann::json& value);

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
 * @brief Throws the Parse/ParseJsonError AgentError for copy operations that
 *        go past the copy budget @p limit (not None) in one run.
 *
 * @param subject Text that names the patched document in the error message.
 */
[[noreturn]] void throwJsonCopyBudgetExceeded(JsonCopyLimit limit, const std::string& subject);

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
 * @brief Throws the Parse/ParseJsonError AgentError of enforceJsonNestingDepth
 *        when the JSON in @p text is nested deeper than @p maxDepth, without
 *        building it.
 *
 * Only the depth is checked: text that is not JSON, or that is malformed
 * before it gets too deep, passes. Takes time linear in the length of @p text.
 */
void enforceJsonTextNestingDepth(const std::string& text, size_t maxDepth, const std::string& subject);

/**
 * @brief Parses @p text and rejects it, without building it, when it is
 *        nested deeper than @p maxDepth. Malformed input throws
 *        nlohmann::json::parse_error as usual.
 *
 * Takes time linear in the length of @p text, whatever its shape.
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
