/**
 * @file test_apply_module.cpp
 * @brief ApplyModule functionality tests
 * 
 * Tests message finding, tool call finding, JSON patch application and state validation
 */

#include <gtest/gtest.h>
#include <limits>
#include <string>

#include "apply/apply.h"
#include "core/session_types.h"
#include "json_patch_test_utils.h"

using namespace agui;

// Message Finding Tests
TEST(ApplyModuleTest, FindMessageById) {
    std::vector<Message> messages;
    messages.push_back(Message::create(MessageRole::User,"Hello"));
    messages.push_back(Message::create(MessageRole::Assistant,"Hi there"));
    messages.push_back(Message::create(MessageRole::User,"How are you?"));
    
    // Get the ID of the second message
    MessageId targetId = messages[1].id();
    
    Message* found = ApplyModule::findMessageById(messages, targetId);
    EXPECT_NE(found, nullptr);
    EXPECT_EQ(found->content(), "Hi there");
}

TEST(ApplyModuleTest, FindMessageByIdNotFound) {
    std::vector<Message> messages;
    messages.push_back(Message::create(MessageRole::User,"Hello"));
    
    MessageId nonExistentId = "nonexistent-id";
    
    Message* found = ApplyModule::findMessageById(messages, nonExistentId);
    EXPECT_EQ(found, nullptr);
}

TEST(ApplyModuleTest, FindMessageByIdConst) {
    std::vector<Message> messages;
    messages.push_back(Message::create(MessageRole::User,"Test"));
    
    const std::vector<Message>& constMessages = messages;
    MessageId targetId = messages[0].id();
    
    const Message* found = ApplyModule::findMessageById(constMessages, targetId);
    EXPECT_NE(found, nullptr);
    EXPECT_EQ(found->content(), "Test");
}

TEST(ApplyModuleTest, FindLastAssistantMessage) {
    std::vector<Message> messages;
    messages.push_back(Message::create(MessageRole::User,"Hello"));
    messages.push_back(Message::create(MessageRole::Assistant,"First response"));
    messages.push_back(Message::create(MessageRole::User,"Another question"));
    messages.push_back(Message::create(MessageRole::Assistant,"Second response"));
    
    Message* found = ApplyModule::findLastAssistantMessage(messages);
    EXPECT_NE(found, nullptr);
    EXPECT_EQ(found->content(), "Second response");
}

TEST(ApplyModuleTest, FindLastAssistantMessageNoAssistant) {
    std::vector<Message> messages;
    messages.push_back(Message::create(MessageRole::User,"Hello"));
    messages.push_back(Message::create(MessageRole::User,"Another message"));
    
    Message* found = ApplyModule::findLastAssistantMessage(messages);
    EXPECT_EQ(found, nullptr);
}

// Tool Call Finding Tests
TEST(ApplyModuleTest, FindToolCallById) {
    Message message = Message::create(MessageRole::Assistant,"");
    
    ToolCall toolCall1;
    toolCall1.id = "call1";
    toolCall1.function.name = "search";
    toolCall1.function.arguments = "{\"query\":\"test\"}";
    
    ToolCall toolCall2;
    toolCall2.id = "call2";
    toolCall2.function.name = "calculate";
    toolCall2.function.arguments = "{\"expr\":\"1+1\"}";
    
    message.addToolCall(toolCall1);
    message.addToolCall(toolCall2);
    
    const ToolCall* found = ApplyModule::findToolCallById(message, "call2");
    EXPECT_NE(found, nullptr);
    EXPECT_EQ(found->function.name, "calculate");
}

TEST(ApplyModuleTest, FindToolCallByIdNotFound) {
    Message message = Message::create(MessageRole::Assistant,"");
    
    ToolCall toolCall;
    toolCall.id = "call1";
    toolCall.function.name = "test";
    message.addToolCall(toolCall);
    
    const ToolCall* found = ApplyModule::findToolCallById(message, "nonexistent");
    EXPECT_EQ(found, nullptr);
}

// JSON Patch Application Tests
TEST(ApplyModuleTest, ApplyJsonPatchMultipleOps) {
    nlohmann::json state = {{"a", 1}};
    
    nlohmann::json patch = nlohmann::json::array();
    patch.push_back({{"op", "add"}, {"path", "/b"}, {"value", 2}});
    patch.push_back({{"op", "add"}, {"path", "/c"}, {"value", 3}});
    
    ApplyModule::applyJsonPatch(state, patch);
    
    ASSERT_TRUE(state.contains("a"));
    ASSERT_TRUE(state.contains("b"));
    ASSERT_TRUE(state.contains("c"));
    EXPECT_EQ(state["b"], 2);
    EXPECT_EQ(state["c"], 3);
}

TEST(ApplyModuleTest, ApplyJsonPatchEmptyPatch) {
    nlohmann::json state = {{"a", 1}};
    nlohmann::json originalState = state;
    
    nlohmann::json patch = nlohmann::json::array();
    
    ApplyModule::applyJsonPatch(state, patch);
    
    // State should remain unchanged
    EXPECT_EQ(state, originalState);
}

// The result of applyJsonPatch on a copy of @p state.
static nlohmann::json patched(nlohmann::json state, const nlohmann::json& patch) {
    ApplyModule::applyJsonPatch(state, patch);
    return state;
}

// Expects applyJsonPatch to reject @p patch with a State/StatePatchFailed
// AgentError whose message contains @p reason, and to leave @p state as it was.
static void expectPatchRejected(const nlohmann::json& state, const nlohmann::json& patch, const std::string& reason) {
    nlohmann::json target = state;
    try {
        ApplyModule::applyJsonPatch(target, patch);
        ADD_FAILURE() << "the patch was applied";
    } catch (const AgentError& e) {
        EXPECT_EQ(e.type(), ErrorType::State);
        EXPECT_EQ(e.code(), ErrorCode::StatePatchFailed);
        EXPECT_NE(e.message().find(reason), std::string::npos) << e.message();
    }
    // Not EXPECT_EQ: on a failure it would print a state that may hold millions of values.
    EXPECT_TRUE(target == state) << "the state changed";
}

static nlohmann::json valueOp(const char* op, const char* path, const nlohmann::json& value) {
    return {{"op", op}, {"path", path}, {"value", value}};
}

static nlohmann::json fromOp(const char* op, const char* from, const char* path) {
    return {{"op", op}, {"from", from}, {"path", path}};
}

TEST(ApplyModuleTest, ApplyJsonPatchFollowsRfc6902) {
    const struct {
        const char* name;
        const char* state;
        const char* patch;
        const char* expected;
    } cases[] = {
        {"\"/\" names the member \"\"", R"({"a":1})", R"([{"op":"add","path":"/","value":2}])", R"({"a":1,"":2})"},
        {"add inserts into an array", R"({"l":[1,3]})", R"([{"op":"add","path":"/l/1","value":2}])",
         R"({"l":[1,2,3]})"},
        {"add appends at \"-\" and at the array's size", R"({"l":[1]})",
         R"([{"op":"add","path":"/l/-","value":2},{"op":"add","path":"/l/2","value":3}])", R"({"l":[1,2,3]})"},
        {"add to null makes an object", R"({"n":null})", R"([{"op":"add","path":"/n/x","value":1}])",
         R"({"n":{"x":1}})"},
        {"replace the root", R"({"a":1})", R"([{"op":"replace","path":"","value":{"b":2}}])", R"({"b":2})"},
        {"remove an array element", R"({"l":[1,2,3]})", R"([{"op":"remove","path":"/l/0"}])", R"({"l":[2,3]})"},
        {"move between members", R"({"a":{"x":1},"b":{}})", R"([{"op":"move","from":"/a/x","path":"/b/y"}])",
         R"({"a":{},"b":{"y":1}})"},
        {"move within an array", R"({"l":[1,2,3]})", R"([{"op":"move","from":"/l/0","path":"/l/-"}])",
         R"({"l":[2,3,1]})"},
        {"copy into its own member", R"({"a":{"x":1}})", R"([{"op":"copy","from":"/a","path":"/a/c"}])",
         R"({"a":{"x":1,"c":{"x":1}}})"},
        {"test, then replace", R"({"a":1})",
         R"([{"op":"test","path":"/a","value":1},{"op":"replace","path":"/a","value":2}])", R"({"a":2})"},
    };
    for (const auto& c : cases) {
        SCOPED_TRACE(c.name);
        EXPECT_EQ(patched(nlohmann::json::parse(c.state), nlohmann::json::parse(c.patch)),
                  nlohmann::json::parse(c.expected));
    }
}

TEST(ApplyModuleTest, ApplyJsonPatchRejectsWhatRfc6902Rejects) {
    const struct {
        const char* name;
        const char* state;
        const char* patch;
        const char* reason;
    } cases[] = {
        {"add under a missing member", R"({"a":1})", R"([{"op":"add","path":"/x/y","value":1}])",
         "key 'x' not found"},
        {"add past the end of an array", R"({"l":[]})", R"([{"op":"add","path":"/l/1","value":1}])",
         "array index 1 is out of range"},
        {"an array index with a leading zero", R"({"l":[1]})", R"([{"op":"add","path":"/l/01","value":1}])",
         "array index '01' must not begin with '0'"},
        {"add inside a number", R"({"a":1})", R"([{"op":"add","path":"/a/b","value":2}])",
         "its parent is a number, not an object or array"},
        {"remove inside a number", R"({"a":1})", R"([{"op":"remove","path":"/a/b"}])",
         "unresolved reference token 'b'"},
        {"remove the root", R"({"a":1})", R"([{"op":"remove","path":""}])", "JSON pointer has no parent"},
        {"move into its own member", R"({"a":{}})", R"([{"op":"move","from":"/a","path":"/a/b"}])",
         "key 'a' not found"},
        {"a failed test after an add", R"({"a":1})",
         R"([{"op":"add","path":"/b","value":2},{"op":"test","path":"/a","value":2}])", "unsuccessful"},
        {"an unknown operation", R"({"a":1})", R"([{"op":"merge","path":"/a"}])",
         "operation value 'merge' is invalid"},
        {"add without a value", R"({"a":1})", R"([{"op":"add","path":"/b"}])",
         "operation 'add' must have member 'value'"},
    };
    for (const auto& c : cases) {
        SCOPED_TRACE(c.name);
        expectPatchRejected(nlohmann::json::parse(c.state), nlohmann::json::parse(c.patch), c.reason);
    }
}

// @p count copies of the whole state into new members "/c1", "/c2", ...: each
// one doubles the state.
static nlohmann::json doublingCopiesPatch(size_t count) {
    nlohmann::json patch = nlohmann::json::array();
    for (size_t i = 1; i <= count; ++i) {
        patch.push_back({{"op", "copy"}, {"from", ""}, {"path", "/c" + std::to_string(i)}});
    }
    return patch;
}

TEST(ApplyModuleTest, ApplyJsonPatchRejectsCopiesPastTheBudget) {
    // 20 copies of {"a":1} into itself would build 2,097,152 JSON values. The
    // 19th copy would take the copies past 1,000,000 values written.
    expectPatchRejected({{"a", 1}}, doublingCopiesPatch(20),
                        "copy operations exceed the budget of 1000000 copied JSON nodes");
}

// A patch that adds a string of 1 MiB at "/s", then copies it @p copies times
// into "/c1", "/c2", ... Each copy costs 1 MiB + 2 bytes of the copy size
// budget of 16 MiB, but only one JSON node of the node budget.
static nlohmann::json largeStringCopiesPatch(size_t copies) {
    nlohmann::json patch = nlohmann::json::array({valueOp("add", "/s", std::string(1u << 20, 'x'))});
    for (size_t i = 1; i <= copies; ++i) {
        patch.push_back({{"op", "copy"}, {"from", "/s"}, {"path", "/c" + std::to_string(i)}});
    }
    return patch;
}

TEST(ApplyModuleTest, MeasureJsonCopyEstimatesTheSerializedSize) {
    // Object 2 + key "ab" (2 + 3) + array (2 + 4 separators + 8 + 5 + 4 + 4).
    const JsonCopyCost cost = measureJsonCopy(nlohmann::json::parse(R"({"ab":[1,"xyz",true,null]})"), {});
    EXPECT_EQ(cost.exceeded, JsonCopyLimit::None);
    EXPECT_EQ(cost.bytes, 34u);
    EXPECT_EQ(cost.nodes, 6u);
    EXPECT_EQ(cost.depth, 2u);
    // UTF-8 byte length, not characters: "é" is two bytes.
    EXPECT_EQ(measureJsonCopy(nlohmann::json("é"), {}).bytes, 4u);
    EXPECT_EQ(measureJsonCopy(nlohmann::json(1.5), {}).bytes, 8u);
    EXPECT_EQ(measureJsonCopy(nlohmann::json(false), {}).bytes, 4u);
}

TEST(ApplyModuleTest, MeasureJsonCopyStopsOnceItIsPastTheBudget) {
    // 100 strings of 1 MiB; the walk stops at the 16th string (the 17th node),
    // which takes it past 16 MiB.
    const nlohmann::json value(100, std::string(1u << 20, 'x'));
    const JsonCopyCost cost = measureJsonCopy(value, {});
    EXPECT_EQ(cost.exceeded, JsonCopyLimit::Bytes);
    EXPECT_EQ(cost.nodes, 17u);

    JsonCopyBudget spent;
    spent.nodes = kMaxCopiedJsonNodesPerRun - 3;
    const JsonCopyCost nodes = measureJsonCopy(nlohmann::json(std::vector<int>(1000, 0)), spent);
    EXPECT_EQ(nodes.exceeded, JsonCopyLimit::Nodes);
    EXPECT_EQ(nodes.nodes, 4u);
}

TEST(ApplyModuleTest, ApplyJsonPatchRejectsCopiesPastTheSizeBudget) {
    // 17 JSON nodes, far below the node budget; 16 x (1 MiB + 2) bytes, past
    // the copy size budget of 16 MiB.
    expectPatchRejected({{"a", 1}}, largeStringCopiesPatch(16), "JSON Patch copy size budget exceeded");
}

TEST(ApplyModuleTest, ApplyJsonPatchChargesCopiesToTheCallersBudget) {
    // An array of 600,000 numbers is 600,001 JSON nodes: one copy fits in the
    // budget of 1,000,000, a second one does not.
    nlohmann::json state = {{"big", nlohmann::json::array()}};
    for (int i = 0; i < 600000; ++i) {
        state["big"].push_back(0);
    }
    JsonCopyBudget budget;
    ApplyModule::applyJsonPatch(state, nlohmann::json::array({fromOp("copy", "/big", "/c1")}), budget);
    EXPECT_EQ(budget.nodes, 600001u);
    EXPECT_EQ(budget.bytes, 2u + 600000u * (8u + 1u));

    const nlohmann::json before = state;
    EXPECT_THROW(
        ApplyModule::applyJsonPatch(state, nlohmann::json::array({fromOp("copy", "/big", "/c2")}), budget),
        AgentError);
    EXPECT_TRUE(state == before) << "the state changed";
    EXPECT_GT(budget.nodes, 1000000u);
}

TEST(ApplyModuleTest, ApplyJsonPatchAcceptsACopyOfExactlyTheSizeBudget) {
    // A string of 16 MiB - 2 bytes costs exactly the copy size budget.
    const nlohmann::json state = {{"s", std::string(kMaxCopyBytes - 2, 'x')}};
    JsonCopyBudget budget;
    nlohmann::json target = state;
    ASSERT_NO_THROW(
        ApplyModule::applyJsonPatch(target, nlohmann::json::array({fromOp("copy", "/s", "/c")}), budget));
    EXPECT_EQ(budget.bytes, kMaxCopyBytes);
    EXPECT_TRUE(target["c"] == state["s"]);

    // Nothing remains: even a copy of a number is past it.
    nlohmann::json small = {{"n", 1}};
    try {
        ApplyModule::applyJsonPatch(small, nlohmann::json::array({fromOp("copy", "/n", "/m")}), budget);
        ADD_FAILURE() << "the patch was applied";
    } catch (const AgentError& e) {
        EXPECT_NE(e.message().find("JSON Patch copy size budget exceeded"), std::string::npos) << e.message();
    }

    // One byte more than the budget is rejected.
    expectPatchRejected({{"s", std::string(kMaxCopyBytes - 1, 'x')}},
                        nlohmann::json::array({fromOp("copy", "/s", "/c")}), "JSON Patch copy size budget exceeded");
}

TEST(ApplyModuleTest, ApplyJsonPatchChargesTheSizeBudgetAcrossCalls) {
    // 15 copies of 1 MiB fit in 16 MiB; the 16th, in a later call, does not.
    JsonCopyBudget budget;
    nlohmann::json state = {{"a", 1}};
    ApplyModule::applyJsonPatch(state, largeStringCopiesPatch(15), budget);
    EXPECT_EQ(budget.bytes, 15u * ((1u << 20) + 2u));

    const nlohmann::json before = state;
    try {
        ApplyModule::applyJsonPatch(state, nlohmann::json::array({fromOp("copy", "/s", "/c16")}), budget);
        ADD_FAILURE() << "the patch was applied";
    } catch (const AgentError& e) {
        EXPECT_NE(e.message().find("JSON Patch copy size budget exceeded"), std::string::npos) << e.message();
    }
    EXPECT_TRUE(state == before) << "the state changed";
    EXPECT_GT(budget.bytes, kMaxCopyBytes) << "a rejected copy leaves the budget spent";

    // A new budget accepts it.
    budget = JsonCopyBudget{};
    ApplyModule::applyJsonPatch(state, nlohmann::json::array({fromOp("copy", "/s", "/c16")}), budget);
    EXPECT_TRUE(state["c16"] == state["s"]);
}

TEST(ApplyModuleTest, ApplyJsonPatchBudgetSaturatesInsteadOfWrapping) {
    // A budget spent to the largest count stays spent after more failed copies.
    JsonCopyBudget budget;
    budget.nodes = std::numeric_limits<size_t>::max();
    budget.bytes = std::numeric_limits<size_t>::max();
    nlohmann::json state = {{"n", 1}};
    for (int i = 0; i < 3; ++i) {
        EXPECT_THROW(ApplyModule::applyJsonPatch(state, nlohmann::json::array({fromOp("copy", "/n", "/m")}), budget),
                     AgentError);
    }
    EXPECT_EQ(budget.nodes, std::numeric_limits<size_t>::max());
    EXPECT_EQ(budget.bytes, std::numeric_limits<size_t>::max());
}

TEST(ApplyModuleTest, ApplyJsonPatchRejectsValuesPastTheDepthLimit) {
    // Each value lands one level below the root ("/b/x": two), so these values
    // would make the state 129 levels deep: one past the limit of 128.
    const nlohmann::json pastLimit = nestedObjectsJson(128);
    const nlohmann::json deepA = {{"a", nestedObjectsJson(127)}, {"b", nlohmann::json::object()}};
    const std::string reason = "exceeds maximum JSON nesting depth of 128";
    expectPatchRejected({{"a", 1}}, nlohmann::json::array({valueOp("add", "/b", pastLimit)}), reason);
    expectPatchRejected({{"a", 1}}, nlohmann::json::array({valueOp("replace", "/a", pastLimit)}), reason);
    expectPatchRejected({{"a", 1}}, nlohmann::json::array({valueOp("test", "/a", pastLimit)}), reason);
    expectPatchRejected(deepA, nlohmann::json::array({fromOp("copy", "/a", "/b/x")}), reason);
    expectPatchRejected(deepA, nlohmann::json::array({fromOp("move", "/a", "/b/x")}), reason);
}

TEST(ApplyModuleTest, ApplyJsonPatchAcceptsValuesAtTheDepthLimit) {
    const nlohmann::json result =
        patched({{"a", 1}}, nlohmann::json::array({valueOp("add", "/b", nestedObjectsJson(127))}));
    EXPECT_EQ(result, (nlohmann::json{{"a", 1}, {"b", nestedObjectsJson(127)}}));
}

// Fastest of three timed applyJsonPatch calls of @p opCount (an even number)
// moves of a member that holds largeDocument(). Only applyJsonPatch is timed.
static Nanoseconds fastestLargeValueMoves(size_t opCount) {
    const nlohmann::json patch = swapMovesPatch(opCount);
    return fastestOfThree([&] {
        nlohmann::json state = {{"a", largeDocument()}};
        const Nanoseconds elapsed = timed([&] { ApplyModule::applyJsonPatch(state, patch); });
        expectLargeDocumentInA(state);
        return elapsed;
    });
}

TEST(ApplyModuleTest, ApplyJsonPatchMoveCostIsLinearInOperationsPlusStateSize) {
    // Each move takes a value of about 1 MB from one member to another.
    const Nanoseconds two = fastestLargeValueMoves(2);
    const Nanoseconds many = fastestLargeValueMoves(kLargeDeltaOps);
    expectCostRatioBelowLimit("applyJsonPatch moving a ~1 MB value", 2, two, kLargeDeltaOps, many);
}

// State Validation Tests
TEST(ApplyModuleTest, ValidateStateObject) {
    nlohmann::json state = {{"key", "value"}};
    
    ASSERT_TRUE(ApplyModule::validateState(state));
}

TEST(ApplyModuleTest, ValidateStateNull) {
    nlohmann::json state = nullptr;
    
    // Null state is not allowed, should return false
    ASSERT_FALSE(ApplyModule::validateState(state));
}

TEST(ApplyModuleTest, ValidateStateEmptyObject) {
    nlohmann::json state = nlohmann::json::object();
    
    ASSERT_TRUE(ApplyModule::validateState(state));
}

TEST(ApplyModuleTest, ValidateStateInvalidArray) {
    nlohmann::json state = nlohmann::json::array({1, 2, 3});
    
    ASSERT_FALSE(ApplyModule::validateState(state));
}

TEST(ApplyModuleTest, ValidateStateInvalidString) {
    nlohmann::json state = "not an object";
    
    ASSERT_FALSE(ApplyModule::validateState(state));
}

TEST(ApplyModuleTest, ValidateStateInvalidNumber) {
    nlohmann::json state = 42;
    
    ASSERT_FALSE(ApplyModule::validateState(state));
}

TEST(ApplyModuleTest, CreateAssistantMessageDifferentIds) {
    MessageId id1 = "id-1";
    MessageId id2 = "id-2";
    
    Message message1 = ApplyModule::createAssistantMessage(id1);
    Message message2 = ApplyModule::createAssistantMessage(id2);
    
    EXPECT_EQ(message1.id(), id1);
    EXPECT_EQ(message2.id(), id2);
    EXPECT_EQ(message1.role(), MessageRole::Assistant);
}

TEST(ApplyModuleTest, CreateToolMessage) {
    ToolCallId toolCallId = "call-123";
    std::string content = "{\"result\": \"success\"}";
    
    Message message = ApplyModule::createToolMessage(toolCallId, content);
    
    EXPECT_EQ(message.role(), MessageRole::Tool);
    EXPECT_EQ(message.content(), content);
    EXPECT_EQ(message.toolCallId(), toolCallId);
}

// Integration Tests
TEST(ApplyModuleTest, FindAndModifyMessage) {
    std::vector<Message> messages;
    messages.push_back(Message::create(MessageRole::User,"Hello"));
    messages.push_back(Message::create(MessageRole::Assistant,"Hi"));
    
    MessageId targetId = messages[1].id();
    Message* found = ApplyModule::findMessageById(messages, targetId);
    
    EXPECT_NE(found, nullptr);
    
    // Modify the found message
    found->appendContent(" there!");
    
    EXPECT_EQ(messages[1].content(), "Hi there!");
}

TEST(ApplyModuleTest, FindAndModifyToolCall) {
    Message message = Message::create(MessageRole::Assistant,"");
    
    ToolCall toolCall;
    toolCall.id = "call1";
    toolCall.function.name = "test";
    toolCall.function.arguments = "";
    message.addToolCall(toolCall);
    
    message.appendEventDelta("call1", "{\"updated\":true}");
    
    const ToolCall* verified = ApplyModule::findToolCallById(message, "call1");
    EXPECT_EQ(verified->function.arguments, "{\"updated\":true}");
}

TEST(ApplyModuleTest, MultipleMessageOperations) {
    std::vector<Message> messages;
    
    // Add user message
    messages.push_back(Message::create(MessageRole::User,"Question"));
    
    // Add assistant message with custom ID
    MessageId assistantId = "assistant-1";
    messages.push_back(ApplyModule::createAssistantMessage(assistantId));
    
    // Find and modify assistant message
    Message* assistant = ApplyModule::findMessageById(messages, assistantId);
    EXPECT_NE(assistant, nullptr);
    assistant->appendContent("Answer");
    
    // Add tool call to assistant message
    ToolCall toolCall;
    toolCall.id = "call1";
    toolCall.function.name = "search";
    assistant->addToolCall(toolCall);
    
    // Add tool result message
    messages.push_back(ApplyModule::createToolMessage("call1", "Result"));
    
    // Verify structure
    EXPECT_EQ(messages.size(), 3);
    EXPECT_EQ(messages[0].role(), MessageRole::User);
    EXPECT_EQ(messages[1].role(), MessageRole::Assistant);
    EXPECT_EQ(messages[2].role(), MessageRole::Tool);
    
    // Find last assistant message
    Message* lastAssistant = ApplyModule::findLastAssistantMessage(messages);
    EXPECT_NE(lastAssistant, nullptr);
    EXPECT_EQ(lastAssistant->id(), assistantId);
}

TEST(ApplyModuleTest, ValidateComplexState) {
    nlohmann::json state = {
        {"user", {
            {"name", "John"},
            {"age", 30},
            {"preferences", {
                {"theme", "dark"},
                {"language", "en"}
            }}
        }},
        {"session", {
            {"id", "session-123"},
            {"active", true}
        }}
    };
    
    ASSERT_TRUE(ApplyModule::validateState(state));
}
