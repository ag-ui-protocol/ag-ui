#pragma once

// Helpers shared by the JSON Patch tests: large and deeply nested documents,
// and the cost of a large patch compared with a small one.

#include <gtest/gtest.h>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdio>
#include <limits>
#include <string>

#include <nlohmann/json.hpp>

namespace agui {

// A document of about 1 MB: kLargeDocKeys string members of 100 characters
// each, plus "counter": 0.
inline constexpr size_t kLargeDocKeys = 10000;
// Number of operations in one large patch.
inline constexpr size_t kLargeDeltaOps = 2000;
// A patch of kLargeDeltaOps cheap operations must cost less than this many
// times a patch of one or two operations on the same document. When each
// operation copies or walks the whole document, the ratio is near
// kLargeDeltaOps.
inline constexpr double kMaxLargeDeltaCostRatio = 20.0;

inline nlohmann::json largeDocument() {
    nlohmann::json doc = nlohmann::json::object();
    for (size_t i = 0; i < kLargeDocKeys; ++i) {
        doc["key" + std::to_string(i)] = std::string(100, 'x');
    }
    doc["counter"] = 0;
    return doc;
}

// A patch of @p count moves that take the value of "/a" to "/b" and back:
// after an even count, the value is in "/a" again.
inline nlohmann::json swapMovesPatch(size_t count) {
    nlohmann::json patch = nlohmann::json::array();
    for (size_t i = 0; i < count; ++i) {
        const bool fromA = i % 2 == 0;
        patch.push_back({{"op", "move"}, {"from", fromA ? "/a" : "/b"}, {"path", fromA ? "/b" : "/a"}});
    }
    return patch;
}

// Expects @p state to be {"a": largeDocument()}, as it is after an even
// number of swapMovesPatch() moves.
inline void expectLargeDocumentInA(const nlohmann::json& state) {
    EXPECT_EQ(state.size(), 1u);
    const auto moved = state.find("a");
    ASSERT_TRUE(moved != state.end());
    EXPECT_EQ(moved->size(), kLargeDocKeys + 1);
}

// {"a":{"a":...1}} with @p depth levels; 0 gives the scalar 1.
inline nlohmann::json nestedObjectsJson(size_t depth) {
    nlohmann::json value = 1;
    for (size_t i = 0; i < depth; ++i) {
        value = nlohmann::json{{"a", value}};
    }
    return value;
}

using Nanoseconds = std::chrono::nanoseconds::rep;

// How long @p run takes.
template <typename Run>
Nanoseconds timed(Run run) {
    const auto start = std::chrono::steady_clock::now();
    run();
    return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - start).count();
}

// Fastest of three runs of @p timedRun, which returns the time it measured.
template <typename TimedRun>
Nanoseconds fastestOfThree(TimedRun timedRun) {
    Nanoseconds fastest = std::numeric_limits<Nanoseconds>::max();
    for (int run = 0; run < 3; ++run) {
        fastest = std::min(fastest, timedRun());
    }
    return fastest;
}

// Expects the patch of @p manyOps operations, which took @p many, to cost
// less than kMaxLargeDeltaCostRatio times the patch of @p fewOps, which took
// @p few, and prints both times.
inline void expectCostRatioBelowLimit(const char* subject, size_t fewOps, Nanoseconds few, size_t manyOps,
                                      Nanoseconds many) {
    const double ratio = static_cast<double>(many) / static_cast<double>(std::max<Nanoseconds>(few, 1));
    std::printf("%s: %zu-op patch %.3f ms, %zu-op patch %.3f ms, ratio %.1f\n", subject, fewOps, few / 1e6, manyOps,
                many / 1e6, ratio);
    EXPECT_LT(ratio, kMaxLargeDeltaCostRatio)
        << fewOps << " ops: " << few << " ns, " << manyOps << " ops: " << many << " ns";
}

}  // namespace agui
