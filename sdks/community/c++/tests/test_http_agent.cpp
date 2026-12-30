/**
 * @file test_http_agent.cpp
 * @brief HttpAgent end-to-end tests
 * 
 * Tests HttpAgent building, running, state management and subscriber management
 */

#include <gtest/gtest.h>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <limits>
#include <memory>
#include <optional>
#include <stdexcept>
#include <thread>
#include <utility>
#include <vector>

#include "agent/http_agent.h"
#include "core/error.h"
#include "core/event.h"
#include "core/json_depth.h"
#include "core/subscriber.h"
#include "core/session_types.h"

using namespace agui;

class TestSubscriber : public IAgentSubscriber {
public:
    int textMessageStartCount = 0;
    int textMessageChunkCount = 0;
    int toolCallStartCount = 0;
    int toolCallChunkCount = 0;

    AgentStateMutation onTextMessageStart(const TextMessageStartEvent& event,
                                          const AgentSubscriberParams& params) override {
        textMessageStartCount++;
        return AgentStateMutation();
    }

    AgentStateMutation onTextMessageChunk(const TextMessageChunkEvent& event,
                                          const AgentSubscriberParams& params) override {
        (void)event;
        (void)params;
        textMessageChunkCount++;
        return AgentStateMutation();
    }

    AgentStateMutation onToolCallStart(const ToolCallStartEvent& event,
                                       const AgentSubscriberParams& params) override {
        (void)event;
        (void)params;
        toolCallStartCount++;
        return AgentStateMutation();
    }

    AgentStateMutation onToolCallChunk(const ToolCallChunkEvent& event,
                                       const AgentSubscriberParams& params) override {
        (void)event;
        (void)params;
        toolCallChunkCount++;
        return AgentStateMutation();
    }
};

class ThrowingTextContentSubscriber : public IAgentSubscriber {
public:
    AgentStateMutation onTextMessageContent(const TextMessageContentEvent&,
                                            const std::string&,
                                            const AgentSubscriberParams&) override {
        throw std::runtime_error("text content subscriber failure");
    }
};

class ThrowingNewMessageSubscriber : public IAgentSubscriber {
public:
    void onNewMessage(const Message&, const AgentSubscriberParams&) override {
        throw std::runtime_error("new message subscriber failure");
    }
};

class ThrowingStateChangedSubscriber : public IAgentSubscriber {
public:
    void onStateChanged(const AgentSubscriberParams&) override {
        throw std::runtime_error("state changed subscriber failure");
    }
};

class ThrowingEventMiddlewareForAgent : public IMiddleware {
public:
    std::unique_ptr<Event> onEvent(std::unique_ptr<Event> event, MiddlewareContext& context) override {
        (void)event;
        (void)context;
        throw std::runtime_error("agent middleware event failure");
    }
};

class StopExecutionMiddlewareForAgent : public IMiddleware {
public:
    bool shouldContinue(const RunAgentInput&, MiddlewareContext& context) override {
        context.shouldContinue = false;
        return false;
    }
};

class ThrowingRequestMiddlewareForAgent : public IMiddleware {
public:
    RunAgentInput onRequest(const RunAgentInput&, MiddlewareContext&) override {
        throw std::runtime_error("request middleware exploded");
    }
};

class ThrowingShouldContinueMiddlewareForAgent : public IMiddleware {
public:
    bool shouldContinue(const RunAgentInput&, MiddlewareContext&) override {
        throw std::runtime_error("shouldContinue exploded");
    }
};

// HttpAgent Builder Tests
TEST(HttpAgentTest, BuilderBasicConstruction) {
    auto agent = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withAgentId(AgentId("test_agent_123"))
        .build();

    ASSERT_NE(agent, nullptr);
    EXPECT_EQ(agent->agentId(), "test_agent_123");
}


TEST(HttpAgentTest, BuilderParameterConfiguration) {
    std::vector<Message> initialMessages = {
        Message("msg_1", MessageRole::User, "Hello"),
        Message("msg_2", MessageRole::Assistant, "Hi there!")
    };

    nlohmann::json initialState = {
        {"counter", 0},
        {"status", "ready"}
    };

    auto agent = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withAgentId(AgentId("agent_456"))
        .withBearerToken("test_token")
        .withTimeout(10)
        .withInitialMessages(initialMessages)
        .withInitialState(initialState)
        .build();

    ASSERT_NE(agent, nullptr);
    EXPECT_EQ(agent->messages().size(), 2);
    EXPECT_EQ(agent->messages()[0].id(), "msg_1");
    EXPECT_EQ(agent->messages()[1].id(), "msg_2");
}


TEST(HttpAgentTest, BuilderMethodChaining) {
    auto agent = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withHeader("X-Custom-Header", "custom_value")
        .withHeader("X-Request-ID", "req_789")
        .withBearerToken("token_abc")
        .withTimeout(15)
        .withAgentId(AgentId("agent_chain"))
        .build();

    ASSERT_NE(agent, nullptr);
    EXPECT_EQ(agent->agentId(), "agent_chain");
}

// Message Management Tests
TEST(HttpAgentTest, MessageManagement) {
    auto agent = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withAgentId(AgentId("agent_msg"))
        .build();

    EXPECT_TRUE(agent->messages().empty());

    Message msg1("msg_1", MessageRole::User, "Hello");
    agent->addMessage(msg1);
    EXPECT_EQ(agent->messages().size(), 1);
    EXPECT_EQ(agent->messages()[0].id(), "msg_1");

    Message msg2("msg_2", MessageRole::Assistant, "Hi");
    agent->addMessage(msg2);
    EXPECT_EQ(agent->messages().size(), 2);

    std::vector<Message> newMessages = {
        Message("msg_3", MessageRole::User, "New message 1"),
        Message("msg_4", MessageRole::Assistant, "New message 2"),
        Message("msg_5", MessageRole::User, "New message 3")
    };
    agent->setMessages(newMessages);
    EXPECT_EQ(agent->messages().size(), 3);
    EXPECT_EQ(agent->messages()[0].id(), "msg_3");
    EXPECT_EQ(agent->messages()[2].id(), "msg_5");
}


// Subscriber Management Tests
TEST(HttpAgentTest, SubscriberManagement) {
    auto agent = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withAgentId(AgentId("agent_sub"))
        .build();

    auto subscriber1 = std::make_shared<TestSubscriber>();
    auto subscriber2 = std::make_shared<TestSubscriber>();

    agent->subscribe(subscriber1);
    agent->subscribe(subscriber2);

    agent->unsubscribe(subscriber1);

    agent->clearSubscribers();
    
    // Test passes if no exceptions thrown
    SUCCEED();
}


TEST(HttpAgentTest, SubscriberNoneCallbackTriggering) {
    auto agent = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withAgentId(AgentId("agent_callback"))
        .build();

    auto subscriber = std::make_shared<TestSubscriber>();
    agent->subscribe(subscriber);

    // Note: This only tests subscriber registration, actual callback triggering requires real events
    EXPECT_EQ(subscriber->textMessageStartCount, 0);
}

// Multiple Agents Tests
TEST(HttpAgentTest, MultipleAgentInstances) {
    auto agent1 = HttpAgent::builder()
        .withUrl("http://localhost:8080")
        .withAgentId(AgentId("agent_1"))
        .build();

    auto agent2 = HttpAgent::builder()
        .withUrl("http://localhost:8081")
        .withAgentId(AgentId("agent_2"))
        .build();

    auto agent3 = HttpAgent::builder()
        .withUrl("http://localhost:8082")
        .withAgentId(AgentId("agent_3"))
        .build();

    EXPECT_EQ(agent1->agentId(), "agent_1");
    EXPECT_EQ(agent2->agentId(), "agent_2");
    EXPECT_EQ(agent3->agentId(), "agent_3");
}

// ─── Mock HTTP Service ───────────────────────────────────────────────────────

/**
 * @brief Synchronous mock that feeds pre-configured SSE chunks to HttpAgent
 *        without any real network I/O.
 */
class MockHttpService : public IHttpService {
public:
    HttpRequest lastSseRequest;
    // Chunks fed to onData callback, one by one
    std::vector<std::string> sseChunks;
    // When true, calls errorCallbackFunc instead of streaming
    bool simulateNetworkError = false;
    std::string networkErrorMessage = "Connection refused";
    bool throwOnSend = false;
    // When true, calls onComplete with cancelled=true (simulates cancelRun())
    bool simulateCancelled = false;
    // When true, calls onComplete with a non-200 HTTP status code
    bool simulateHttpError = false;
    int httpErrorStatusCode = 500;

    void sendRequest(const HttpRequest&, HttpResponseCallback, HttpErrorCallback) override {}

    void sendSseRequest(const HttpRequest& request, SseDataCallback onData,
                        SseCompleteCallback onComplete, HttpErrorCallback onError) override {
        lastSseRequest = request;
        if (throwOnSend) {
            throw std::runtime_error("sendSseRequest exploded");
        }
        if (simulateNetworkError) {
            if (onError) {
                onError(AgentError(ErrorType::Network, ErrorCode::NetworkError, networkErrorMessage));
            }
            return;
        }

        if (simulateCancelled) {
            if (onComplete) {
                HttpResponse resp;
                resp.cancelled = true;
                onComplete(resp);
            }
            return;
        }

        if (simulateHttpError) {
            if (onComplete) {
                HttpResponse resp;
                resp.statusCode = httpErrorStatusCode;
                onComplete(resp);
            }
            return;
        }

        // Feed each SSE chunk synchronously
        for (const auto& chunk : sseChunks) {
            if (onData) {
                HttpResponse resp;
                resp.statusCode = 200;
                resp.content = chunk;
                onData(resp);
            }
        }

        // Signal stream completion
        if (onComplete) {
            HttpResponse resp;
            resp.statusCode = 200;
            resp.content = "success";
            onComplete(resp);
        }
    }
};

// Helper: build a minimal agent with the given mock service injected
static std::unique_ptr<HttpAgent> makeAgentWithMock(std::unique_ptr<MockHttpService> mock) {
    auto agent = HttpAgent::builder()
        .withUrl("http://mock-host/run")
        .withAgentId(AgentId("mock_agent"))
        .build();
    agent->setHttpService(std::move(mock));
    return agent;
}

// ─── Core Path Tests ─────────────────────────────────────────────────────────

TEST(HttpAgentTest, RunAgentCallsOnSuccessOnNormalCompletion) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"msg1\",\"role\":\"assistant\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"msg1\",\"delta\":\"Hello\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_END\",\"messageId\":\"msg1\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    RunAgentResult capturedResult;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult& result) {
            successCalled = true;
            capturedResult = result;
        },
        [&](const std::string&) {
            errorCalled = true;
        });

    EXPECT_TRUE(successCalled);
    EXPECT_FALSE(errorCalled);
    // One new message should have been produced during this run
    ASSERT_EQ(capturedResult.newMessages.size(), 1);
    EXPECT_EQ(capturedResult.newMessages[0].content(), "Hello");
}

TEST(HttpAgentTest, RunAgentCallsOnErrorOnRunErrorEvent) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"RUN_ERROR\",\"message\":\"Something went wrong\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& err) {
            errorCalled = true;
            capturedError = err;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_FALSE(capturedError.empty());
}

TEST(HttpAgentTest, RunAgentCallsOnErrorOnNetworkFailure) {
    auto mock = std::make_unique<MockHttpService>();
    mock->simulateNetworkError = true;
    mock->networkErrorMessage = "Connection refused";

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            EXPECT_TRUE(error.find("Connection refused") != std::string::npos);
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
}

TEST(HttpAgentTest, RunAgentFailsOnMalformedJsonEvent) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {not valid json}\n\n",
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("Malformed SSE event payload"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentSkipsUnknownEventTypeAndSucceeds) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"FUTURE_EVENT\",\"payload\":123}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"msg1\",\"role\":\"assistant\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"msg1\",\"delta\":\"Hello\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_END\",\"messageId\":\"msg1\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult& result) {
            successCalled = true;
            ASSERT_EQ(result.newMessages.size(), 1);
            EXPECT_EQ(result.newMessages[0].content(), "Hello");
        },
        [&](const std::string&) {
            errorCalled = true;
        });

    EXPECT_TRUE(successCalled);
    EXPECT_FALSE(errorCalled);
}

TEST(HttpAgentTest, RunAgentFailsWhenEventMiddlewareThrows) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));
    agent->use(std::make_shared<ThrowingEventMiddlewareForAgent>());

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("agent middleware event failure"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenTypeFieldIsMissing) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("type"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsForKnownEventMissingRequiredField) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"delta\":\"Hello\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("messageId"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsForLifecycleViolation) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"msg1\",\"delta\":\"Hello\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("has not been started"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenRunFinishesWithIncompleteMessage) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"msg1\",\"role\":\"assistant\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("RUN_FINISHED"), std::string::npos);
    EXPECT_NE(capturedError.find("msg1"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentAppliesTextMessageChunksDirectly) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CHUNK\",\"messageId\":\"msg1\",\"role\":\"assistant\",\"name\":\"planner\",\"delta\":\"Hello\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CHUNK\",\"delta\":\" World\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));
    auto subscriber = std::make_shared<TestSubscriber>();
    agent->subscribe(subscriber);

    bool successCalled = false;
    bool errorCalled = false;
    RunAgentResult capturedResult;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult& result) {
            successCalled = true;
            capturedResult = result;
        },
        [&](const std::string&) {
            errorCalled = true;
        });

    EXPECT_TRUE(successCalled);
    EXPECT_FALSE(errorCalled);
    ASSERT_EQ(capturedResult.newMessages.size(), 1);
    EXPECT_EQ(capturedResult.newMessages[0].content(), "Hello World");
    EXPECT_EQ(capturedResult.newMessages[0].name(), "planner");
    EXPECT_EQ(subscriber->textMessageStartCount, 0);
    EXPECT_EQ(subscriber->textMessageChunkCount, 2);
}

TEST(HttpAgentTest, RunAgentAppliesToolCallChunksDirectly) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TOOL_CALL_CHUNK\",\"toolCallId\":\"call1\",\"toolCallName\":\"search\",\"parentMessageId\":\"msg1\",\"delta\":\"{\\\"query\\\":\"}\n\n",
        "data: {\"type\":\"TOOL_CALL_CHUNK\",\"delta\":\"\\\"weather\\\"}\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));
    auto subscriber = std::make_shared<TestSubscriber>();
    agent->subscribe(subscriber);

    bool successCalled = false;
    bool errorCalled = false;
    RunAgentResult capturedResult;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult& result) {
            successCalled = true;
            capturedResult = result;
        },
        [&](const std::string&) {
            errorCalled = true;
        });

    EXPECT_TRUE(successCalled);
    EXPECT_FALSE(errorCalled);
    ASSERT_EQ(capturedResult.newMessages.size(), 1);
    ASSERT_EQ(capturedResult.newMessages[0].toolCalls().size(), 1);
    EXPECT_EQ(capturedResult.newMessages[0].id(), "msg1");
    EXPECT_EQ(capturedResult.newMessages[0].toolCalls()[0].function.name, "search");
    EXPECT_EQ(capturedResult.newMessages[0].toolCalls()[0].function.arguments, "{\"query\":\"weather\"}");
    EXPECT_EQ(subscriber->toolCallStartCount, 0);
    EXPECT_EQ(subscriber->toolCallChunkCount, 2);
}

TEST(HttpAgentTest, RunAgentFailsWhenTextContentSubscriberThrows) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"msg1\",\"role\":\"assistant\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"msg1\",\"delta\":\"Hello\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));
    agent->subscribe(std::make_shared<ThrowingTextContentSubscriber>());

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("Subscriber callback failed"), std::string::npos);
    EXPECT_NE(capturedError.find("event notification"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenNewMessageSubscriberThrows) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"msg1\",\"role\":\"assistant\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));
    agent->subscribe(std::make_shared<ThrowingNewMessageSubscriber>());

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("onNewMessage"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenStateChangedSubscriberThrows) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"STATE_SNAPSHOT\",\"snapshot\":{\"count\":1}}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));
    agent->subscribe(std::make_shared<ThrowingStateChangedSubscriber>());

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("onStateChanged"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenActivityDeltaContentIsInvalidJson) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":\"PLAN\",\"patch\":[{\"op\":\"replace\",\"path\":\"/step\",\"value\":2}]}\n\n",
    };

    Message activity = Message::createWithId("act1", MessageRole::Activity, "{not-json");
    activity.setActivityType("PLAN");

    auto agent = HttpAgent::builder()
        .withUrl("http://mock-host/run")
        .withAgentId(AgentId("mock_agent"))
        .withInitialMessages({activity})
        .build();
    agent->setHttpService(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("ActivityDeltaEvent"), std::string::npos);
    EXPECT_NE(capturedError.find("act1"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenActivityDeltaPatchCannotBeApplied) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":\"PLAN\",\"patch\":[{\"op\":\"remove\",\"path\":\"/missing\"}]}\n\n",
    };

    Message activity = Message::createWithId("act1", MessageRole::Activity, "{\"step\":1}");
    activity.setActivityType("PLAN");

    auto agent = HttpAgent::builder()
        .withUrl("http://mock-host/run")
        .withAgentId(AgentId("mock_agent"))
        .withInitialMessages({activity})
        .build();
    agent->setHttpService(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("ActivityDeltaEvent"), std::string::npos);
    EXPECT_NE(capturedError.find("act1"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentMiddlewareStopUsesSafeErrorCallback) {
    auto mock = std::make_unique<MockHttpService>();
    auto agent = makeAgentWithMock(std::move(mock));
    agent->use(std::make_shared<StopExecutionMiddlewareForAgent>());

    bool errorCalled = false;

    EXPECT_NO_THROW(agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) {},
        [&](const std::string& error) {
            errorCalled = true;
            EXPECT_EQ(error, "Middleware stopped execution");
            throw std::runtime_error("onError exploded");
        }));

    EXPECT_TRUE(errorCalled);
}

TEST(HttpAgentTest, RunAgentStartFailureUsesSafeErrorCallback) {
    auto mock = std::make_unique<MockHttpService>();
    mock->throwOnSend = true;

    auto agent = makeAgentWithMock(std::move(mock));

    bool errorCalled = false;

    EXPECT_NO_THROW(agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) {},
        [&](const std::string& error) {
            errorCalled = true;
            EXPECT_NE(error.find("Failed to start agent run"), std::string::npos);
            throw std::runtime_error("onError exploded");
        }));

    EXPECT_TRUE(errorCalled);
}

TEST(HttpAgentTest, RunAgentReportsRequestMiddlewareException) {
    auto mock = std::make_unique<MockHttpService>();
    auto agent = makeAgentWithMock(std::move(mock));
    agent->use(std::make_shared<ThrowingRequestMiddlewareForAgent>());

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    EXPECT_NO_THROW(agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        }));

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("Request middleware failed"), std::string::npos);
    EXPECT_NE(capturedError.find("request middleware exploded"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentReportsShouldContinueException) {
    auto mock = std::make_unique<MockHttpService>();
    auto agent = makeAgentWithMock(std::move(mock));
    agent->use(std::make_shared<ThrowingShouldContinueMiddlewareForAgent>());

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    EXPECT_NO_THROW(agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        }));

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("Request middleware failed"), std::string::npos);
    EXPECT_NE(capturedError.find("shouldContinue exploded"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentSerializesParentRunIdFromParams) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };
    auto* mockPtr = mock.get();

    auto agent = makeAgentWithMock(std::move(mock));

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";
    params.withParentRunId("parent-42");

    bool successCalled = false;
    agent->runAgent(
        params,
        [&](const RunAgentResult&) { successCalled = true; },
        [&](const std::string&) { FAIL() << "runAgent should not fail"; });

    ASSERT_TRUE(successCalled);
    nlohmann::json requestJson = nlohmann::json::parse(mockPtr->lastSseRequest.body);
    ASSERT_TRUE(requestJson.contains("parentRunId"));
    EXPECT_EQ(requestJson["parentRunId"], "parent-42");
}

TEST(HttpAgentTest, RunAgentFailsWhenFirstTextChunkHasNoMessageContext) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CHUNK\",\"delta\":\"Hello\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) { successCalled = true; },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("TEXT_MESSAGE_CHUNK"), std::string::npos);
    EXPECT_NE(capturedError.find("missing required context"), std::string::npos);
}

TEST(HttpAgentTest, RunAgentFailsWhenToolCallChunkCannotCreateTarget) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"TOOL_CALL_CHUNK\",\"toolCallId\":\"tool-1\",\"delta\":\"{}\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) { successCalled = true; },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("TOOL_CALL_CHUNK"), std::string::npos);
    EXPECT_NE(capturedError.find("toolCallName"), std::string::npos);
}

// ─── H-5: Multi-run state persistence ────────────────────────────────────────

// Verify that state and messages produced by run N are available to run N+1.
TEST(HttpAgentTest, MultiRunStatePersistsAcrossRuns) {
    // Run 1: server sends a STATE_SNAPSHOT and a text message
    auto mock1 = std::make_unique<MockHttpService>();
    mock1->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: {\"type\":\"STATE_SNAPSHOT\",\"snapshot\":{\"counter\":1}}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"msg-1\",\"role\":\"assistant\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"msg-1\",\"delta\":\"hello\"}\n\n",
        "data: {\"type\":\"TEXT_MESSAGE_END\",\"messageId\":\"msg-1\"}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = HttpAgent::builder()
        .withUrl("http://mock-host/run")
        .withAgentId(AgentId("mock_agent"))
        .build();
    agent->setHttpService(std::move(mock1));

    bool run1Success = false;
    RunAgentParams params1;
    params1.threadId = "t1";
    params1.runId = "r1";
    agent->runAgent(params1,
                    [&](const RunAgentResult&) { run1Success = true; },
                    [](const std::string&) {});

    ASSERT_TRUE(run1Success);
    // State from run 1 should be persisted
    EXPECT_EQ(agent->state().value("counter", 0), 1);
    // Message from run 1 should be in history
    ASSERT_EQ(agent->messages().size(), 1u);
    EXPECT_EQ(agent->messages()[0].id(), "msg-1");

    // Run 2: server sends a STATE_DELTA on top of run 1 state
    auto mock2 = std::make_unique<MockHttpService>();
    mock2->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r2\"}\n\n",
        "data: {\"type\":\"STATE_DELTA\",\"delta\":[{\"op\":\"replace\",\"path\":\"/counter\",\"value\":2}]}\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r2\"}\n\n",
    };
    agent->setHttpService(std::move(mock2));

    bool run2Success = false;
    RunAgentParams params2;
    params2.threadId = "t1";
    params2.runId = "r2";
    agent->runAgent(params2,
                    [&](const RunAgentResult& result) {
                        run2Success = true;
                        // newState in result should reflect the delta
                        EXPECT_EQ(result.newState.value("counter", 0), 2);
                        // newMessages should be empty (no messages added in run 2)
                        EXPECT_TRUE(result.newMessages.empty());
                    },
                    [](const std::string&) {});

    ASSERT_TRUE(run2Success);
    // Agent's persistent state should now be counter=2
    EXPECT_EQ(agent->state().value("counter", 0), 2);
    // Message from run 1 is still in history (accumulates across runs)
    EXPECT_EQ(agent->messages().size(), 1u);
}

// ─── H-6: Per-run subscriber cleanup ─────────────────────────────────────────

// Counting subscriber that records how many times onRunFinished is called.
class CountingRunFinishedSubscriber : public IAgentSubscriber {
public:
    int runFinishedCount = 0;
    AgentStateMutation onRunFinished(const RunFinishedEvent&, const AgentSubscriberParams&) override {
        runFinishedCount++;
        return AgentStateMutation();
    }
};

// Per-run subscribers added via RunAgentParams must NOT be called in subsequent runs.
TEST(HttpAgentTest, PerRunSubscribersAreRemovedAfterRun) {
    auto makeChunks = [](const std::string& runId) -> std::vector<std::string> {
        return {
            "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"" + runId + "\"}\n\n",
            "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"" + runId + "\"}\n\n",
        };
    };

    auto agent = HttpAgent::builder()
        .withUrl("http://mock-host/run")
        .withAgentId(AgentId("mock_agent"))
        .build();

    // Run 1: add a per-run subscriber via RunAgentParams
    auto perRunSub = std::make_shared<CountingRunFinishedSubscriber>();
    auto mock1 = std::make_unique<MockHttpService>();
    mock1->sseChunks = makeChunks("r1");
    agent->setHttpService(std::move(mock1));

    RunAgentParams params1;
    params1.threadId = "t1";
    params1.runId = "r1";
    params1.subscribers.push_back(perRunSub);

    agent->runAgent(params1, [](const RunAgentResult&) {}, [](const std::string&) {});

    EXPECT_EQ(perRunSub->runFinishedCount, 1) << "Per-run subscriber should fire once in run 1";

    // Run 2: the per-run subscriber from run 1 must NOT be present
    auto mock2 = std::make_unique<MockHttpService>();
    mock2->sseChunks = makeChunks("r2");
    agent->setHttpService(std::move(mock2));

    RunAgentParams params2;
    params2.threadId = "t1";
    params2.runId = "r2";
    // No per-run subscriber added for run 2

    agent->runAgent(params2, [](const RunAgentResult&) {}, [](const std::string&) {});

    // Count should still be 1, not 2 — the subscriber was cleaned up after run 1
    EXPECT_EQ(perRunSub->runFinishedCount, 1)
        << "Per-run subscriber from run 1 must not fire during run 2";
}

// ─── cancelRun test ───────────────────────────────────────────────────────────

// Cancellation must invoke onError (not onSuccess) with a message containing "cancelled".
TEST(HttpAgentTest, CancelledRunCallsOnError) {
    auto mock = std::make_unique<MockHttpService>();
    mock->simulateCancelled = true;

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) {
            successCalled = true;
        },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("cancelled"), std::string::npos);
}

// ─── roleFromString test ──────────────────────────────────────────────────────

// An unknown role string must throw AgentError (Parse type, ParseEventError code).
TEST(HttpAgentTest, RoleFromStringUnknownRoleThrows) {
    try {
        Message::roleFromString("invalid_role");
        FAIL() << "Expected AgentError to be thrown for unknown role";
    } catch (const AgentError& e) {
        EXPECT_EQ(e.type(), ErrorType::Parse);
        EXPECT_EQ(e.code(), ErrorCode::ParseEventError);
        EXPECT_NE(e.message().find("invalid_role"), std::string::npos);
    }
}

// ── T-3: HTTP 4xx/5xx error response handling ─────────────────────────────────

// HTTP 500 response must invoke onError (not onSuccess).
TEST(HttpAgentTest, RunAgentCallsOnErrorOnHttp500) {
    auto mock = std::make_unique<MockHttpService>();
    mock->simulateHttpError = true;
    mock->httpErrorStatusCode = 500;

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) { successCalled = true; },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("500"), std::string::npos);
}

// HTTP 404 response must invoke onError (not onSuccess).
TEST(HttpAgentTest, RunAgentCallsOnErrorOnHttp404) {
    auto mock = std::make_unique<MockHttpService>();
    mock->simulateHttpError = true;
    mock->httpErrorStatusCode = 404;

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    bool errorCalled = false;
    std::string capturedError;

    agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) { successCalled = true; },
        [&](const std::string& error) {
            errorCalled = true;
            capturedError = error;
        });

    EXPECT_FALSE(successCalled);
    EXPECT_TRUE(errorCalled);
    EXPECT_NE(capturedError.find("404"), std::string::npos);
}

// Middleware notifyError must be called when HTTP 4xx/5xx is received.
TEST(HttpAgentTest, RunAgentNotifiesMiddlewareOnHttpError) {
    auto mock = std::make_unique<MockHttpService>();
    mock->simulateHttpError = true;
    mock->httpErrorStatusCode = 503;

    auto agent = makeAgentWithMock(std::move(mock));

    // Use the ErrorCapturingMiddleware pattern inline
    class ErrorCapturingMW : public IMiddleware {
    public:
        int errorCount = 0;
        std::unique_ptr<AgentError> onError(std::unique_ptr<AgentError> error,
                                            MiddlewareContext&) override {
            errorCount++;
            return error;
        }
    };

    auto errorMW = std::make_shared<ErrorCapturingMW>();
    agent->use(errorMW);

    agent->runAgent(
        RunAgentParams(),
        [&](const RunAgentResult&) {},
        [&](const std::string&) {});

    EXPECT_EQ(errorMW->errorCount, 1);
}

// ─── JSON Nesting Depth Tests ────────────────────────────────────────────────

static std::string nestedArrays(size_t depth) {
    return std::string(depth, '[') + std::string(depth, ']');
}

// An object nested @p depth levels: {"a":{"a":...{}}}.
static std::string nestedObjects(size_t depth) {
    std::string text;
    for (size_t i = 1; i < depth; ++i) {
        text += "{\"a\":";
    }
    text += "{}";
    text += std::string(depth - 1, '}');
    return text;
}

static std::string stateSnapshotChunk(const std::string& snapshot) {
    return "data: {\"type\":\"STATE_SNAPSHOT\",\"snapshot\":" + snapshot + "}\n\n";
}

static std::string stateSnapshotEvent(const std::string& snapshot) {
    return "{\"type\":\"STATE_SNAPSHOT\",\"snapshot\":" + snapshot + "}";
}

// Nesting depth of a JSON value, measured without recursion (scalars are 0).
static size_t testJsonDepth(const nlohmann::json& root) {
    size_t maxDepth = 0;
    std::vector<std::pair<const nlohmann::json*, size_t>> stack{{&root, 0}};
    while (!stack.empty()) {
        auto [node, depth] = stack.back();
        stack.pop_back();
        if (!node->is_structured()) {
            continue;
        }
        maxDepth = std::max(maxDepth, depth + 1);
        for (const auto& child : *node) {
            stack.emplace_back(&child, depth + 1);
        }
    }
    return maxDepth;
}

// Records the AgentError that ends a run, so tests can check its type and code.
class RunFailureRecorder : public IAgentSubscriber {
public:
    std::optional<AgentError> failure;

    void onRunFailed(const AgentError& error, const AgentSubscriberParams&) override { failure = error; }
};

struct DepthRun {
    bool success = false;
    std::string error;                  // text passed to the onError callback
    std::optional<AgentError> failure;  // error passed to IAgentSubscriber::onRunFailed
    nlohmann::json state;
    std::vector<Message> messages;
};

static const std::string kRunStartedEvent = "{\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}";
static const std::string kRunFinishedEvent = "{\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}";

// Runs one agent over @p stream (one SSE data payload each), in order.
// When @p maxDepth is empty the builder default is used.
static DepthRun runEventStream(const std::vector<std::string>& stream,
                               std::optional<size_t> maxDepth = std::nullopt,
                               const std::vector<Message>& initialMessages = {}) {
    auto mock = std::make_unique<MockHttpService>();
    for (const auto& event : stream) {
        mock->sseChunks.push_back("data: " + event + "\n\n");
    }

    auto builder = HttpAgent::builder();
    builder.withUrl("http://mock-host/run").withAgentId(AgentId("mock_agent")).withInitialMessages(initialMessages);
    if (maxDepth) {
        builder.withMaxJsonDepth(*maxDepth);
    }
    auto agent = builder.build();
    agent->setHttpService(std::move(mock));
    auto recorder = std::make_shared<RunFailureRecorder>();
    agent->subscribe(recorder);

    DepthRun run;
    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";
    agent->runAgent(
        params,
        [&](const RunAgentResult&) { run.success = true; },
        [&](const std::string& e) { run.error = e; });
    run.failure = recorder->failure;
    run.state = agent->state();
    run.messages = agent->messages();
    return run;
}

// Runs RUN_STARTED, each of @p events (one SSE data payload each), RUN_FINISHED.
// When @p maxDepth is empty the builder default is used.
static DepthRun runDepthEvents(const std::vector<std::string>& events,
                               std::optional<size_t> maxDepth = std::nullopt,
                               const std::vector<Message>& initialMessages = {}) {
    std::vector<std::string> stream = {kRunStartedEvent};
    stream.insert(stream.end(), events.begin(), events.end());
    stream.push_back(kRunFinishedEvent);
    return runEventStream(stream, maxDepth, initialMessages);
}

// Checks that @p run failed with the nesting depth error for @p limit:
// type Parse, code ParseJsonError, and a message that names the limit.
static void expectDepthRejection(const DepthRun& run, size_t limit, const std::string& subject = "") {
    EXPECT_FALSE(run.success);
    ASSERT_TRUE(run.failure.has_value()) << "run did not fail; onError text: " << run.error;
    EXPECT_EQ(run.failure->type(), ErrorType::Parse) << run.failure->what();
    EXPECT_EQ(run.failure->code(), ErrorCode::ParseJsonError) << run.failure->what();
    EXPECT_NE(run.failure->message().find(subject + " exceeds maximum JSON nesting depth of " +
                                          std::to_string(limit)),
              std::string::npos)
        << run.failure->message();
    EXPECT_NE(run.error.find("exceeds maximum JSON nesting depth of " + std::to_string(limit)), std::string::npos)
        << run.error;
}

// ─── Child-process runs ──────────────────────────────────────────────────────
//
// A payload far deeper than any limit is run in a child process (a gtest death
// test). The child prints one outcome line and exits with code 0. If a
// regression lets the payload through and the child runs out of stack, the
// death test assertion fails ("died by signal") instead of the test binary.

static std::string describeRun(const DepthRun& run) {
    std::string text = run.success ? "outcome=success" : "outcome=failed";
    if (run.failure) {
        text += " type=" + std::to_string(static_cast<int>(run.failure->type())) +
                " code=" + std::to_string(static_cast<int>(run.failure->code()));
    } else {
        text += " type=none code=none";
    }
    text += " stateDepth=" + std::to_string(testJsonDepth(run.state));
    text += " message=" + (run.failure ? run.failure->message() : run.error);
    return text;
}

[[noreturn]] static void exitWithOutcome(const std::string& outcome) {
    std::fprintf(stderr, "%s\n", outcome.c_str());
    std::fflush(stderr);
    std::_Exit(0);
}

// Death tests use the "threadsafe" style, which runs the child by re-running
// the test binary instead of forking a process that may have started threads.
// GTEST_FLAG_SET exists from GoogleTest 1.12.0; older versions, down to the
// 1.10.0 that the README supports, set a flag through GTEST_FLAG().
static void useThreadsafeDeathTests() {
#ifdef GTEST_FLAG_SET
    GTEST_FLAG_SET(death_test_style, "threadsafe");
#else
    ::testing::GTEST_FLAG(death_test_style) = "threadsafe";
#endif
}

// Regex for describeRun() of a run rejected with the depth error for @p limit.
static std::string depthRejectionPattern(size_t limit, const std::string& stateDepth = "[0-9]+") {
    return "outcome=failed type=" + std::to_string(static_cast<int>(ErrorType::Parse)) +
           " code=" + std::to_string(static_cast<int>(ErrorCode::ParseJsonError)) + " stateDepth=" + stateDepth +
           " message=.*exceeds maximum JSON nesting depth of " + std::to_string(limit);
}

#define EXPECT_RUN_OUTCOME_IN_CHILD(runExpression, pattern)                                       \
    do {                                                                                          \
        useThreadsafeDeathTests();                                                                \
        EXPECT_EXIT(exitWithOutcome(describeRun(runExpression)), ::testing::ExitedWithCode(0),    \
                    pattern);                                                                     \
    } while (false)

TEST(HttpAgentDepthDeathTest, RunAgentFailsCleanlyOnDeeplyNestedArrayPayload) {
    EXPECT_RUN_OUTCOME_IN_CHILD(runDepthEvents({stateSnapshotEvent(nestedArrays(100000))}),
                                depthRejectionPattern(kEventPayloadDepthLimit, "1"));
}

TEST(HttpAgentDepthDeathTest, RunAgentFailsCleanlyOnDeeplyNestedObjectPayload) {
    EXPECT_RUN_OUTCOME_IN_CHILD(runDepthEvents({stateSnapshotEvent(nestedObjects(100000))}),
                                depthRejectionPattern(kEventPayloadDepthLimit, "1"));
}

// ─── Pinned limits ───────────────────────────────────────────────────────────

TEST(HttpAgentTest, DefaultAndMaximumJsonDepthLimitsArePinned) {
    EXPECT_EQ(HttpAgent::kDefaultMaxJsonDepth, 64u);
    EXPECT_EQ(HttpAgent::kMaxAllowedJsonDepth, 128u);
    EXPECT_EQ(kDefaultJsonDepthLimit, 64u);
    EXPECT_EQ(kMaxJsonDepthLimit, 128u);
    EXPECT_EQ(kEventEnvelopeDepth, 4u);
    EXPECT_EQ(kEventPayloadDepthLimit, 132u);
    EXPECT_EQ(EventHandler({}, nlohmann::json::object()).maxJsonDepth(), 64u);
    EXPECT_EQ(kMaxCopiedJsonNodesPerRun, 1000000u);
}

TEST(HttpAgentTest, DefaultBuiltAgentAcceptsDepth64AndRejectsDepth65) {
    // The limit is the depth of the state, not of the event that carries it.
    // Literal depths, so a changed default fails here.
    DepthRun arraysAtLimit = runDepthEvents({stateSnapshotEvent(nestedArrays(64))});
    EXPECT_TRUE(arraysAtLimit.success) << arraysAtLimit.error;
    EXPECT_EQ(testJsonDepth(arraysAtLimit.state), 64u);

    DepthRun objectsAtLimit = runDepthEvents({stateSnapshotEvent(nestedObjects(64))});
    EXPECT_TRUE(objectsAtLimit.success) << objectsAtLimit.error;
    EXPECT_EQ(testJsonDepth(objectsAtLimit.state), 64u);

    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedArrays(65))}), 64,
                         "Agent state from STATE_SNAPSHOT");
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedObjects(65))}), 64,
                         "Agent state from STATE_SNAPSHOT");
}

// ─── Object nesting ──────────────────────────────────────────────────────────

TEST(HttpAgentTest, RunAgentRejectsObjectNestingPastConfiguredDepth) {
    DepthRun within = runDepthEvents({stateSnapshotEvent(nestedObjects(10))}, 10);
    EXPECT_TRUE(within.success) << within.error;
    EXPECT_EQ(testJsonDepth(within.state), 10u);

    DepthRun past = runDepthEvents({stateSnapshotEvent(nestedObjects(11))}, 10);
    expectDepthRejection(past, 10, "Agent state from STATE_SNAPSHOT");
    EXPECT_EQ(past.state, nlohmann::json::object()) << "rejected snapshot must not change state";
}

TEST(HttpAgentTest, RunAgentRejectsObjectsInsideArraysPastDepth) {
    // Alternating containers count every level, objects and arrays alike.
    std::string mixed = "1";
    for (size_t i = 0; i < 32; ++i) {
        mixed = (i % 2 == 0) ? "[" + mixed + "]" : "{\"k\":" + mixed + "}";
    }
    // 32 levels in the snapshot.
    EXPECT_TRUE(runDepthEvents({stateSnapshotEvent(mixed)}, 32).success);
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(mixed)}, 31), 31, "Agent state from STATE_SNAPSHOT");
}

// ─── One value limit on every path ───────────────────────────────────────────

// STATE_DELTA that adds @p value as member "a" of the state.
static std::string addStateMemberEvent(const std::string& value) {
    return "{\"type\":\"STATE_DELTA\",\"delta\":[{\"op\":\"add\",\"path\":\"/a\",\"value\":" + value + "}]}";
}

// A patch that replaces the whole document ("/" names the root) with @p value.
static std::string replaceRootPatch(const std::string& value) {
    return "[{\"op\":\"replace\",\"path\":\"/\",\"value\":" + value + "}]";
}

// STATE_DELTA that replaces the whole state with @p value, three levels below
// the top of the payload: the event, the patch and the operation.
static std::string replaceStateRootEvent(const std::string& value) {
    return "{\"type\":\"STATE_DELTA\",\"delta\":" + replaceRootPatch(value) + "}";
}

static std::string activitySnapshotEvent(const std::string& content) {
    return "{\"type\":\"ACTIVITY_SNAPSHOT\",\"messageId\":\"act1\",\"activityType\":\"PLAN\",\"content\":" +
           content + "}";
}

// ACTIVITY_DELTA that adds @p value at @p path of the content of message act1.
static std::string addActivityEvent(const std::string& path, const std::string& value) {
    return "{\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":\"PLAN\",\"patch\":[{\"op\":"
           "\"add\",\"path\":\"" +
           path + "\",\"value\":" + value + "}]}";
}

static Message emptyActivityMessage() {
    Message activity = Message::createWithId("act1", MessageRole::Activity, "{}");
    activity.setActivityType("PLAN");
    return activity;
}

// Depth of the content of the only message of @p run.
static size_t activityContentDepth(const DepthRun& run) {
    if (run.messages.size() != 1u) {
        ADD_FAILURE() << "expected one message, got " << run.messages.size();
        return 0;
    }
    return testJsonDepth(nlohmann::json::parse(run.messages[0].content()));
}

TEST(HttpAgentTest, StateAtDepthLimitIsAcceptedFromSnapshotAndDelta) {
    for (const bool objects : {false, true}) {
        SCOPED_TRACE(objects ? "objects" : "arrays");
        const std::string atLimit = objects ? nestedObjects(64) : nestedArrays(64);

        DepthRun snapshot = runDepthEvents({stateSnapshotEvent(atLimit)});
        EXPECT_TRUE(snapshot.success) << snapshot.error;
        EXPECT_EQ(testJsonDepth(snapshot.state), 64u);

        // The state object holds a value of 63 levels: 64 in all.
        DepthRun delta = runDepthEvents({addStateMemberEvent(objects ? nestedObjects(63) : nestedArrays(63))});
        EXPECT_TRUE(delta.success) << delta.error;
        EXPECT_EQ(testJsonDepth(delta.state), 64u);
    }
}

TEST(HttpAgentTest, StateOneLevelPastDepthLimitIsRejectedFromSnapshotAndDelta) {
    for (const bool objects : {false, true}) {
        SCOPED_TRACE(objects ? "objects" : "arrays");
        const std::string pastLimit = objects ? nestedObjects(65) : nestedArrays(65);

        DepthRun snapshot = runDepthEvents({stateSnapshotEvent(pastLimit)});
        expectDepthRejection(snapshot, 64, "Agent state from STATE_SNAPSHOT");
        EXPECT_EQ(snapshot.state, nlohmann::json::object());

        // A delta whose own payload is shallow but whose result is 65 deep:
        // adding 32 levels inside the innermost container of /a (32 levels)
        // gives 1 + 2 * 32.
        std::string path = "/a";
        for (size_t i = 0; i < 32; ++i) {
            path += objects ? "/a" : "/0";
        }
        const std::string half = objects ? nestedObjects(32) : nestedArrays(32);
        DepthRun deepened = runDepthEvents(
            {stateSnapshotEvent("{\"a\":" + half + "}"),
             "{\"type\":\"STATE_DELTA\",\"delta\":[{\"op\":\"add\",\"path\":\"" + path + "\",\"value\":" + half +
                 "}]}"});
        expectDepthRejection(deepened, 64, "Agent state after STATE_DELTA");
        EXPECT_EQ(testJsonDepth(deepened.state), 33u);
    }
}

TEST(HttpAgentTest, ActivityContentAtDepthLimitIsAcceptedFromSnapshotAndDelta) {
    for (const bool objects : {false, true}) {
        SCOPED_TRACE(objects ? "objects" : "arrays");
        const std::string atLimit = objects ? nestedObjects(64) : nestedArrays(64);

        DepthRun snapshot = runDepthEvents({activitySnapshotEvent(atLimit)});
        EXPECT_TRUE(snapshot.success) << snapshot.error;
        EXPECT_EQ(activityContentDepth(snapshot), 64u);

        DepthRun delta = runDepthEvents({addActivityEvent("/a", objects ? nestedObjects(63) : nestedArrays(63))},
                                        std::nullopt, {emptyActivityMessage()});
        EXPECT_TRUE(delta.success) << delta.error;
        EXPECT_EQ(activityContentDepth(delta), 64u);
    }
}

TEST(HttpAgentTest, ActivityContentOneLevelPastDepthLimitIsRejectedFromSnapshotAndDelta) {
    for (const bool objects : {false, true}) {
        SCOPED_TRACE(objects ? "objects" : "arrays");
        const std::string pastLimit = objects ? nestedObjects(65) : nestedArrays(65);

        DepthRun snapshot = runDepthEvents({activitySnapshotEvent(pastLimit)}, std::nullopt, {emptyActivityMessage()});
        expectDepthRejection(snapshot, 64, "ActivitySnapshotEvent: content of message 'act1'");
        EXPECT_EQ(activityContentDepth(snapshot), 1u) << "rejected snapshot must not change content";

        // A shallow ACTIVITY_DELTA payload whose result is 65 deep.
        std::string path = "/a";
        for (size_t i = 0; i < 32; ++i) {
            path += objects ? "/a" : "/0";
        }
        const std::string half = objects ? nestedObjects(32) : nestedArrays(32);
        DepthRun delta = runDepthEvents({addActivityEvent("/a", half), addActivityEvent(path, half)}, std::nullopt,
                                        {emptyActivityMessage()});
        expectDepthRejection(delta, 64, "ActivityDeltaEvent: content of message 'act1'");
        EXPECT_EQ(activityContentDepth(delta), 33u);
    }
}

TEST(HttpAgentTest, EventPayloadIsBoundedByOneFixedLimit) {
    // A CUSTOM event is not a state or activity value, so only the payload
    // bound applies, whatever the configured limit.
    auto customEvent = [](size_t valueDepth) {
        return "{\"type\":\"CUSTOM\",\"name\":\"n\",\"value\":" + nestedArrays(valueDepth) + "}";
    };
    for (const std::optional<size_t> configured : {std::optional<size_t>(), std::optional<size_t>(1)}) {
        SCOPED_TRACE(configured ? "limit 1" : "default limit");
        DepthRun atPayloadLimit = runDepthEvents({customEvent(kEventPayloadDepthLimit - 1)}, configured);
        EXPECT_TRUE(atPayloadLimit.success) << atPayloadLimit.error;
        expectDepthRejection(runDepthEvents({customEvent(kEventPayloadDepthLimit)}, configured),
                             kEventPayloadDepthLimit, "SSE event payload");
    }

    // A payload more than the envelope deeper than the value limit is parsed,
    // and the value limit rejects the state it would build.
    DepthRun replaced = runDepthEvents({replaceStateRootEvent(nestedArrays(64))});
    EXPECT_TRUE(replaced.success) << replaced.error;
    EXPECT_EQ(testJsonDepth(replaced.state), 64u);
    expectDepthRejection(runDepthEvents({replaceStateRootEvent(nestedArrays(65))}), 64,
                         "Agent state after STATE_DELTA");
}

// A RUN_STARTED that echoes the run input, as a server may, holding one
// message: the deepest envelope around a value the SDK keeps.
static std::string runStartedEchoingMessage(const std::string& messageJson) {
    return "{\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\",\"input\":{\"threadId\":\"t1\",\"runId\":"
           "\"r1\",\"state\":{},\"messages\":[" +
           messageJson + "],\"tools\":[],\"context\":[],\"forwardedProps\":{}}}";
}

// Activity message act1 with @p content (a JSON value) as its content.
static std::string activityMessageJson(const std::string& content) {
    return "{\"id\":\"act1\",\"role\":\"activity\",\"activityType\":\"PLAN\",\"content\":" + content + "}";
}

TEST(HttpAgentTest, RunAgentAcceptsAnActivityAtTheLimitEchoedInRunStarted) {
    // The content sits four levels deep in the payload: the event, "input",
    // "messages" and the message.
    for (const std::optional<size_t> configured : {std::optional<size_t>(), std::optional<size_t>(128)}) {
        const size_t limit = configured.value_or(64);
        SCOPED_TRACE("limit " + std::to_string(limit));
        const DepthRun run = runEventStream(
            {runStartedEchoingMessage(activityMessageJson(nestedObjects(limit))), kRunFinishedEvent}, configured);
        EXPECT_TRUE(run.success) << run.error;
    }
}

TEST(HttpAgentTest, RunAgentWithSmallDepthLimitAcceptsEventsWithoutDeepValues) {
    // The configured limit applies to the state and activity content the SDK
    // keeps. A MESSAGES_SNAPSHOT with a tool call is six levels deep and
    // holds neither.
    const std::string toolCallSnapshot =
        "{\"type\":\"MESSAGES_SNAPSHOT\",\"messages\":[{\"id\":\"m1\",\"role\":\"assistant\",\"toolCalls\":[{\"id\":"
        "\"tc1\",\"type\":\"function\",\"function\":{\"name\":\"f\",\"arguments\":\"{}\"}}]}]}";
    const DepthRun run = runDepthEvents({toolCallSnapshot}, 2);
    EXPECT_TRUE(run.success) << run.error;
    ASSERT_EQ(run.messages.size(), 1u);
    EXPECT_EQ(run.messages[0].toolCalls().size(), 1u);

    // The state is still held to the limit.
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedArrays(3))}, 2), 2,
                         "Agent state from STATE_SNAPSHOT");
}

TEST(JsonDepthTest, NestingDepthCountsObjectsAndArrays) {
    EXPECT_EQ(jsonNestingDepth(nlohmann::json(1)), 0u);
    EXPECT_EQ(jsonNestingDepth(nlohmann::json::object()), 1u);
    EXPECT_EQ(jsonNestingDepth(nlohmann::json::array()), 1u);
    EXPECT_EQ(jsonNestingDepth(nlohmann::json::parse(nestedObjects(70))), 70u);
    EXPECT_EQ(jsonNestingDepth(nlohmann::json::parse(nestedArrays(70))), 70u);
    EXPECT_EQ(jsonNestingDepth(nlohmann::json::parse("{\"a\":[{\"b\":[1]}],\"c\":{}}")), 4u);
}

static void expectDepthError(const std::function<void()>& action, size_t limit, const std::string& subject) {
    try {
        action();
        ADD_FAILURE() << "no error for a document nested past " << limit;
    } catch (const AgentError& e) {
        EXPECT_EQ(e.type(), ErrorType::Parse) << e.what();
        EXPECT_EQ(e.code(), ErrorCode::ParseJsonError) << e.what();
        EXPECT_EQ(e.message(), subject + " exceeds maximum JSON nesting depth of " + std::to_string(limit));
    }
}

TEST(JsonDepthTest, ParseWithDepthLimitRejectsObjectsAndArraysOneLevelPast) {
    EXPECT_NO_THROW(parseJsonWithDepthLimit(nestedObjects(64), 64, "doc"));
    EXPECT_NO_THROW(parseJsonWithDepthLimit(nestedArrays(64), 64, "doc"));
    expectDepthError([] { parseJsonWithDepthLimit(nestedObjects(65), 64, "doc"); }, 64, "doc");
    expectDepthError([] { parseJsonWithDepthLimit(nestedArrays(65), 64, "doc"); }, 64, "doc");
}

using Nanoseconds = std::chrono::nanoseconds::rep;

// Fastest of three timed calls of @p parse.
static Nanoseconds fastestParse(const std::function<void()>& parse) {
    Nanoseconds fastest = std::numeric_limits<Nanoseconds>::max();
    for (int run = 0; run < 3; ++run) {
        const auto start = std::chrono::steady_clock::now();
        parse();
        const auto elapsed = std::chrono::steady_clock::now() - start;
        fastest = std::min(fastest, std::chrono::duration_cast<std::chrono::nanoseconds>(elapsed).count());
    }
    return fastest;
}

TEST(JsonDepthTest, ParseWithDepthLimitCostIsLinearInSiblingCount) {
    // Every SSE event goes through parseJsonWithDepthLimit. Sibling containers
    // must not make it cost more than a plain parse by more than a constant
    // factor: a parse that rescans the parent container whenever a child
    // object closes costs N^2 / 2 steps on these N siblings.
    constexpr size_t kSiblings = 8000;
    constexpr double kMaxCostRatio = 10.0;
    std::string arrayOfObjects = "[";
    std::string objectOfObjects = "{";
    for (size_t i = 0; i < kSiblings; ++i) {
        arrayOfObjects += i == 0 ? "{}" : ",{}";
        objectOfObjects += (i == 0 ? "\"k" : ",\"k") + std::to_string(i) + "\":{}";
    }
    arrayOfObjects += "]";
    objectOfObjects += "}";

    for (const std::string* text : {&arrayOfObjects, &objectOfObjects}) {
        SCOPED_TRACE(text->substr(0, 12));
        const Nanoseconds plain = fastestParse([&] { (void)nlohmann::json::parse(*text); });
        const Nanoseconds limited = fastestParse([&] { (void)parseJsonWithDepthLimit(*text, 64, "doc"); });
        const double ratio = static_cast<double>(limited) / static_cast<double>(std::max<Nanoseconds>(plain, 1));
        std::printf("%zu siblings: plain parse %.3f ms, depth-limited parse %.3f ms, ratio %.1f\n", kSiblings,
                    plain / 1e6, limited / 1e6, ratio);
        EXPECT_LT(ratio, kMaxCostRatio) << "plain: " << plain << " ns, depth-limited: " << limited << " ns";
    }
}

TEST(JsonDepthTest, EnforceRejectsObjectsAndArraysOneLevelPast) {
    const nlohmann::json objects65 = nlohmann::json::parse(nestedObjects(65));
    const nlohmann::json arrays65 = nlohmann::json::parse(nestedArrays(65));
    EXPECT_NO_THROW(enforceJsonNestingDepth(objects65, 65, "doc"));
    EXPECT_NO_THROW(enforceJsonNestingDepth(arrays65, 65, "doc"));
    expectDepthError([&] { enforceJsonNestingDepth(objects65, 64, "doc"); }, 64, "doc");
    expectDepthError([&] { enforceJsonNestingDepth(arrays65, 64, "doc"); }, 64, "doc");
}

static void expectBuilderRejectsDepth(size_t depth);

TEST(HttpAgentTest, BuilderRejectsZeroMaxJsonDepth) {
    expectBuilderRejectsDepth(0);
    EXPECT_NO_THROW(HttpAgent::builder().withUrl("http://mock-host/run").withMaxJsonDepth(1).build());
}

TEST(HttpAgentTest, RunAgentAcceptsNestingWithinDefaultDepth) {
    // State object (1) + arrays (2..limit) reaches the limit exactly.
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        stateSnapshotChunk("{\"a\":" + nestedArrays(HttpAgent::kDefaultMaxJsonDepth - 1) + "}"),
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };

    auto agent = makeAgentWithMock(std::move(mock));

    bool successCalled = false;
    std::string capturedError;

    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";

    agent->runAgent(
        params,
        [&](const RunAgentResult&) { successCalled = true; },
        [&](const std::string& error) { capturedError = error; });

    EXPECT_TRUE(successCalled) << capturedError;
}

TEST(HttpAgentTest, RunAgentHonorsConfiguredMaxJsonDepth) {
    auto runWithLimit = [](size_t limit, size_t depth, std::string& error) {
        auto mock = std::make_unique<MockHttpService>();
        mock->sseChunks = {
            "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
            stateSnapshotChunk(nestedArrays(depth)),
            "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        };
        auto agent = HttpAgent::builder()
            .withUrl("http://mock-host/run")
            .withAgentId(AgentId("mock_agent"))
            .withMaxJsonDepth(limit)
            .build();
        agent->setHttpService(std::move(mock));

        bool ok = false;
        RunAgentParams params;
        params.threadId = "t1";
        params.runId = "r1";
        agent->runAgent(
            params,
            [&](const RunAgentResult&) { ok = true; },
            [&](const std::string& e) { error = e; });
        return ok;
    };

    std::string error;
    // The limit is the depth of the state itself.
    EXPECT_TRUE(runWithLimit(10, 10, error)) << error;
    EXPECT_FALSE(runWithLimit(10, 11, error));
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedArrays(11))}, 10), 10,
                         "Agent state from STATE_SNAPSHOT");
    // However deep the payload, the configured limit rejects the state.
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedArrays(13))}, 10), 10,
                         "Agent state from STATE_SNAPSHOT");
}

// Runs one STATE_SNAPSHOT of the given array depth with the given depth limit
// on a std::thread with default attributes (512 KB of stack on macOS, smaller
// than a main thread), so the limit must leave real stack margin there. Call
// it only inside EXPECT_RUN_OUTCOME_IN_CHILD: if the limit stops holding, the
// thread can run out of stack, and that must fail the death test assertion,
// not crash the test binary.
static DepthRun runSnapshotOnDefaultThread(size_t snapshotDepth, std::optional<size_t> maxDepth = std::nullopt) {
    DepthRun run;
    std::thread worker([&]() { run = runDepthEvents({stateSnapshotEvent(nestedArrays(snapshotDepth))}, maxDepth); });
    worker.join();
    return run;
}

// Like runDepthEvents, on a std::thread with default attributes (512 KB of
// stack on macOS). Call it only inside EXPECT_RUN_OUTCOME_IN_CHILD.
static DepthRun runDepthEventsOnDefaultThread(const std::vector<std::string>& events,
                                              const std::vector<Message>& initialMessages = {}) {
    DepthRun run;
    std::thread worker([&]() { run = runDepthEvents(events, std::nullopt, initialMessages); });
    worker.join();
    return run;
}

// Like runSnapshotOnDefaultThread, with a STATE_DELTA that builds a state of
// the given depth (a payload three levels deeper).
static DepthRun runDeepestDeltaOnDefaultThread(size_t stateDepth, size_t maxDepth) {
    DepthRun run;
    std::thread worker([&]() { run = runDepthEvents({replaceStateRootEvent(nestedArrays(stateDepth))}, maxDepth); });
    worker.join();
    return run;
}

TEST(HttpAgentDepthDeathTest, RunAgentParsesDeepestDefaultSnapshotOnDefaultThread) {
    // A snapshot of depth 64 is the deepest state the default limit accepts.
    EXPECT_RUN_OUTCOME_IN_CHILD(runSnapshotOnDefaultThread(64), "outcome=success type=none code=none stateDepth=64 ");
}

TEST(HttpAgentDepthDeathTest, RunAgentRejectsSnapshotOneLevelPastDefaultOnDefaultThread) {
    EXPECT_RUN_OUTCOME_IN_CHILD(runSnapshotOnDefaultThread(65), depthRejectionPattern(64, "1"));
    // A snapshot of depth 511 was accepted by the former default of 512 and
    // exhausted this thread's stack in Debug builds; it is now rejected.
    EXPECT_RUN_OUTCOME_IN_CHILD(runSnapshotOnDefaultThread(511), depthRejectionPattern(kEventPayloadDepthLimit, "1"));
}

// Checks that build() with @p depth throws a Validation/ValidationError AgentError.
static void expectBuilderRejectsDepth(size_t depth) {
    try {
        HttpAgent::builder().withUrl("http://mock-host/run").withMaxJsonDepth(depth).build();
        ADD_FAILURE() << "build() accepted a depth limit of " << depth;
    } catch (const AgentError& e) {
        EXPECT_EQ(e.type(), ErrorType::Validation) << e.what();
        EXPECT_EQ(e.code(), ErrorCode::ValidationError) << e.what();
    }
}

TEST(HttpAgentTest, BuilderRejectsUnboundedMaxJsonDepth) {
    expectBuilderRejectsDepth(SIZE_MAX);
    expectBuilderRejectsDepth(129);
    EXPECT_NO_THROW(HttpAgent::builder().withUrl("http://mock-host/run").withMaxJsonDepth(128).build());
}

TEST(HttpAgentTest, BuilderRejectsMaxJsonDepthAboveAllowedMaximum) {
    try {
        HttpAgent::builder()
            .withUrl("http://mock-host/run")
            .withMaxJsonDepth(HttpAgent::kMaxAllowedJsonDepth + 1)
            .build();
        FAIL() << "build() accepted a depth limit above the maximum";
    } catch (const AgentError& e) {
        EXPECT_EQ(e.type(), ErrorType::Validation);
        EXPECT_EQ(e.code(), ErrorCode::ValidationError);
        EXPECT_NE(std::string(e.what()).find("at most " + std::to_string(HttpAgent::kMaxAllowedJsonDepth)),
                  std::string::npos)
            << e.what();
    }
}

TEST(HttpAgentDepthDeathTest, RunAgentParsesDeepestAllowedSnapshotOnDefaultThread) {
    EXPECT_RUN_OUTCOME_IN_CHILD(runSnapshotOnDefaultThread(128, 128),
                                "outcome=success type=none code=none stateDepth=128 ");
    EXPECT_RUN_OUTCOME_IN_CHILD(runSnapshotOnDefaultThread(129, 128), depthRejectionPattern(128, "1"));
    // So do a STATE_DELTA that replaces the state with one at the largest
    // limit (a payload of 131 levels) and the deepest payload the bound lets
    // through: a RUN_STARTED that echoes an activity message at that limit.
    EXPECT_RUN_OUTCOME_IN_CHILD(runDeepestDeltaOnDefaultThread(128, 128),
                                "outcome=success type=none code=none stateDepth=128 ");
    EXPECT_RUN_OUTCOME_IN_CHILD(
        runDepthEventsOnDefaultThread({runStartedEchoingMessage(activityMessageJson(nestedArrays(128)))}),
        "outcome=success type=none code=none stateDepth=1 ");
}

// Runs one agent over RUN_STARTED, @p middleEvent, RUN_FINISHED with the
// default depth limit. Returns true when the run succeeds.
static bool runWithMiddleEvent(const std::string& middleEvent, std::string& error) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks = {
        "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
        "data: " + middleEvent + "\n\n",
        "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n",
    };
    auto agent = makeAgentWithMock(std::move(mock));

    bool ok = false;
    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";
    agent->runAgent(
        params,
        [&](const RunAgentResult&) { ok = true; },
        [&](const std::string& e) { error = e; });
    return ok;
}

// The 600-level fixtures below must exceed every depth limit a builder accepts.
static_assert(600 > kEventPayloadDepthLimit, "600-level fixtures must exceed the payload depth limit");

TEST(HttpAgentTest, RunAgentSkipsUnknownEventTypeNestedPastMaxDepth) {
    std::string error;
    EXPECT_TRUE(runWithMiddleEvent("{\"type\":\"FUTURE_EVENT\",\"data\":" + nestedArrays(600) + "}", error))
        << error;
    DepthRun objects = runDepthEvents({"{\"type\":\"FUTURE_EVENT\",\"data\":" + nestedObjects(600) + "}"});
    EXPECT_TRUE(objects.success) << objects.error;
}

TEST(HttpAgentDepthDeathTest, RunAgentSkipsUnknownEventTypeAtAnyNestingDepth) {
    // Reading the type of a too-deep event must not recurse per level.
    EXPECT_RUN_OUTCOME_IN_CHILD(
        runDepthEvents({"{\"type\":\"FUTURE_EVENT\",\"data\":" + nestedArrays(100000) + "}"}),
        "outcome=success type=none code=none stateDepth=1 ");
    EXPECT_RUN_OUTCOME_IN_CHILD(
        runDepthEvents({"{\"type\":\"FUTURE_EVENT\",\"data\":" + nestedObjects(100000) + "}"}),
        "outcome=success type=none code=none stateDepth=1 ");
}

TEST(HttpAgentTest, RunAgentSkipsUnknownEventTypeThatFollowsDeepField) {
    std::string error;
    EXPECT_TRUE(runWithMiddleEvent("{\"data\":" + nestedArrays(600) + ",\"type\":\"FUTURE_EVENT\"}", error))
        << error;
}

TEST(HttpAgentTest, RunAgentFailsForKnownEventTypeNestedPastMaxDepth) {
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedArrays(600))}), kEventPayloadDepthLimit,
                         "SSE event payload");
    expectDepthRejection(runDepthEvents({stateSnapshotEvent(nestedObjects(600))}), kEventPayloadDepthLimit,
                         "SSE event payload");
}

TEST(HttpAgentTest, RunAgentFailsForEventWithoutTypeNestedPastMaxDepth) {
    expectDepthRejection(runDepthEvents({"{\"data\":" + nestedArrays(600) + "}"}), kEventPayloadDepthLimit,
                         "SSE event payload");
}

TEST(HttpAgentTest, RunAgentFailsForMalformedUnknownEventNestedPastMaxDepth) {
    // The closing brace of the event object is missing. The payload is rejected
    // at the depth limit before the parser reaches the missing brace.
    expectDepthRejection(runDepthEvents({"{\"type\":\"FUTURE_EVENT\",\"data\":" + nestedArrays(600)}),
                         kEventPayloadDepthLimit, "SSE event payload");
}

TEST(HttpAgentTest, RunAgentIgnoresNestedTypeFieldWhenEventIsTooDeep) {
    // Only the top-level "type" names the event; a nested one does not.
    expectDepthRejection(
        runDepthEvents({"{\"type\":\"STATE_SNAPSHOT\",\"snapshot\":{\"type\":\"FUTURE_EVENT\",\"x\":" +
                        nestedArrays(600) + "}}"}),
        kEventPayloadDepthLimit, "SSE event payload");
}

// ─── Accumulated Nesting Depth Tests ─────────────────────────────────────────

// Each delta adds kLevelsPerDelta levels to the state: one leaves it within the
// default limit, and two take it past.
static constexpr size_t kLevelsPerDelta = 56;
static_assert(1 + kLevelsPerDelta <= 64 && 1 + 2 * kLevelsPerDelta > 64,
              "one delta must fit the default limit and two must not");
// Few enough deltas that the accumulated document stays shallow (at most
// 1 + kDeltaCount * kLevelsPerDelta levels) even if the check regresses, so a
// regression fails an assertion instead of exhausting the stack.
static constexpr size_t kDeltaCount = 4;

// Patch operation k (0-based) adds kLevelsPerDelta nested containers inside the
// innermost container that operation k - 1 created: arrays reached through
// index 0, or objects reached through key "a". Each operation fits the
// limit on its own; only the accumulated document grows past it.
static std::string deepeningPatchOp(size_t k, bool objects = false) {
    std::string path = "/a";
    for (size_t i = 0; i < k * kLevelsPerDelta; ++i) {
        path += objects ? "/a" : "/0";
    }
    const std::string value = objects ? nestedObjects(kLevelsPerDelta) : nestedArrays(kLevelsPerDelta);
    return "{\"op\":\"add\",\"path\":\"" + path + "\",\"value\":" + value + "}";
}

static void expectStateDeltaAccumulationRejected(bool objects) {
    std::vector<std::string> events;
    for (size_t k = 0; k < kDeltaCount; ++k) {
        events.push_back("{\"type\":\"STATE_DELTA\",\"delta\":[" + deepeningPatchOp(k, objects) + "]}");
    }

    DepthRun run = runDepthEvents(events);

    expectDepthRejection(run, 64, "Agent state after STATE_DELTA");
    // The first delta (depth 1 + kLevelsPerDelta) is within the limit and stays
    // applied; the second would double that and is rejected without changing state.
    ASSERT_TRUE(run.state.contains("a"));
    EXPECT_EQ(testJsonDepth(run.state), 1 + kLevelsPerDelta);
}

TEST(HttpAgentTest, RunAgentRejectsStateDeltaThatExceedsMaxDepthAfterApply) {
    expectStateDeltaAccumulationRejected(false);
}

TEST(HttpAgentTest, RunAgentRejectsObjectStateDeltaThatExceedsMaxDepthAfterApply) {
    expectStateDeltaAccumulationRejected(true);
}

TEST(HttpAgentTest, RunAgentRejectsActivityDeltaThatExceedsMaxDepthAfterApply) {
    std::vector<std::string> events;
    for (size_t k = 0; k < kDeltaCount; ++k) {
        events.push_back("{\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":\"PLAN\",\"patch\":[" +
                         deepeningPatchOp(k) + "]}");
    }

    Message activity = Message::createWithId("act1", MessageRole::Activity, "{}");
    activity.setActivityType("PLAN");

    DepthRun run = runDepthEvents(events, std::nullopt, {activity});

    // The depth error keeps its own type and code; it is not wrapped as a
    // StatePatchFailed error.
    expectDepthRejection(run, 64, "ActivityDeltaEvent: content of message 'act1'");
    ASSERT_EQ(run.messages.size(), 1u);
    const nlohmann::json content = nlohmann::json::parse(run.messages[0].content());
    ASSERT_TRUE(content.contains("a"));
    EXPECT_EQ(testJsonDepth(content), 1 + kLevelsPerDelta);
}

TEST(HttpAgentDepthDeathTest, RunAgentChecksStateDepthAfterEachPatchOperation) {
    // One STATE_DELTA whose copy operations each double the depth of "/a".
    // The limit must hold after every operation, not only after the event.
    // The snapshot fits the limit; one copy roughly doubles it past the limit.
    // Without a check after each operation the intermediate document reaches
    // 40 * 2^10 levels, so the run happens in a child process.
    constexpr size_t kInitialDepth = 40;
    constexpr size_t kCopyOps = 10;
    std::string ops;
    size_t depth = kInitialDepth;
    for (size_t i = 0; i < kCopyOps; ++i) {
        std::string path = "/a";
        for (size_t j = 0; j < depth; ++j) {
            path += "/0";
        }
        ops += (i == 0 ? "" : ",") + std::string("{\"op\":\"copy\",\"from\":\"/a\",\"path\":\"") + path + "\"}";
        depth *= 2;
    }

    EXPECT_RUN_OUTCOME_IN_CHILD(runDepthEvents({stateSnapshotEvent("{\"a\":" + nestedArrays(kInitialDepth) + "}"),
                                                "{\"type\":\"STATE_DELTA\",\"delta\":[" + ops + "]}"}),
                                depthRejectionPattern(64, std::to_string(1 + kInitialDepth)));
}

TEST(HttpAgentDepthDeathTest, RunAgentRejectsPathPastLimitBeforeCopyingTheRootIntoIt) {
    // The path is plain text, so the payload is only 3 levels deep. Applied,
    // the copy would build one object per segment inside the root it copies
    // and then copy that chain, recursing once per level.
    std::string path;
    for (size_t i = 0; i < 100000; ++i) {
        path += "/a";
    }
    const std::string copyRoot = "{\"op\":\"copy\",\"from\":\"/\",\"path\":\"" + path + "\"}";
    EXPECT_RUN_OUTCOME_IN_CHILD(
        runDepthEventsOnDefaultThread({"{\"type\":\"STATE_DELTA\",\"delta\":[" + copyRoot + "]}"}),
        depthRejectionPattern(64, "1"));
    EXPECT_RUN_OUTCOME_IN_CHILD(
        runDepthEventsOnDefaultThread({"{\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":"
                                       "\"PLAN\",\"patch\":[" +
                                       copyRoot + "]}"},
                                      {emptyActivityMessage()}),
        depthRejectionPattern(64, "1"));
}

// ─── Supplied State Depth Tests ──────────────────────────────────────────────
//
// State that the caller or a subscriber supplies must meet the same nesting
// depth limit as state that events build. It is checked where it enters, so a
// later STATE_DELTA is never blamed for it.

static const std::string kShallowStateDelta =
    "{\"type\":\"STATE_DELTA\",\"delta\":[{\"op\":\"add\",\"path\":\"/flag\",\"value\":true}]}";

// Runs RUN_STARTED, @p events, RUN_FINISHED on an existing agent.
static DepthRun runEventsOnAgent(HttpAgent& agent, const std::vector<std::string>& events) {
    auto mock = std::make_unique<MockHttpService>();
    mock->sseChunks.push_back("data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n");
    for (const auto& event : events) {
        mock->sseChunks.push_back("data: " + event + "\n\n");
    }
    mock->sseChunks.push_back("data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n");
    agent.setHttpService(std::move(mock));
    auto recorder = std::make_shared<RunFailureRecorder>();

    DepthRun run;
    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";
    params.subscribers = {recorder};
    agent.runAgent(
        params,
        [&](const RunAgentResult&) { run.success = true; },
        [&](const std::string& e) { run.error = e; });
    run.failure = recorder->failure;
    run.state = agent.state();
    run.messages = agent.messages();
    return run;
}

// Checks that @p action throws the supplied-state depth error for @p limit:
// type Validation, code ValidationError, and a message naming @p source.
static void expectSuppliedStateRejected(const std::function<void()>& action, size_t limit,
                                        const std::string& source) {
    try {
        action();
        ADD_FAILURE() << "state from " << source << " nested past " << limit << " was accepted";
    } catch (const AgentError& e) {
        EXPECT_EQ(e.type(), ErrorType::Validation) << e.what();
        EXPECT_EQ(e.code(), ErrorCode::ValidationError) << e.what();
        EXPECT_EQ(e.message(),
                  "Agent state from " + source + " exceeds maximum JSON nesting depth of " + std::to_string(limit));
    }
}

TEST(JsonDepthTest, SuppliedStateDepthRejectsOneLevelPast) {
    const nlohmann::json objects64 = nlohmann::json::parse(nestedObjects(64));
    const nlohmann::json arrays65 = nlohmann::json::parse(nestedArrays(65));
    EXPECT_NO_THROW(validateSuppliedStateDepth(objects64, 64, "src"));
    EXPECT_NO_THROW(validateSuppliedStateDepth(nlohmann::json(), 1, "src"));
    expectSuppliedStateRejected([&] { validateSuppliedStateDepth(objects64, 63, "src"); }, 63, "src");
    expectSuppliedStateRejected([&] { validateSuppliedStateDepth(arrays65, 64, "src"); }, 64, "src");
}

TEST(HttpAgentTest, BuildRejectsInitialStateNestedPastMaxDepth) {
    // Rejected by build(), not by the first STATE_DELTA of a later run.
    expectSuppliedStateRejected(
        [] {
            auto agent = HttpAgent::builder()
                             .withUrl("http://mock-host/run")
                             .withInitialState(nlohmann::json::parse(nestedObjects(65)))
                             .build();
            const DepthRun run = runEventsOnAgent(*agent, {kShallowStateDelta});
            ADD_FAILURE() << "build() accepted the state; the run then reported: "
                          << (run.failure ? run.failure->message() : run.error);
        },
        64, "withInitialState()");

    // The configured limit applies, whichever order the builder calls come in.
    expectSuppliedStateRejected(
        [] {
            HttpAgent::builder()
                .withUrl("http://mock-host/run")
                .withInitialState(nlohmann::json::parse(nestedArrays(11)))
                .withMaxJsonDepth(10)
                .build();
        },
        10, "withInitialState()");
}

TEST(HttpAgentTest, InitialStateAtMaxDepthStillAcceptsStateDeltas) {
    auto agent = HttpAgent::builder()
                     .withUrl("http://mock-host/run")
                     .withInitialState(nlohmann::json::parse(nestedObjects(64)))
                     .build();
    const DepthRun run = runEventsOnAgent(*agent, {kShallowStateDelta});
    EXPECT_TRUE(run.success) << run.error;
    EXPECT_EQ(run.state.value("flag", false), true);
    EXPECT_EQ(testJsonDepth(run.state), 64u);
}

TEST(HttpAgentTest, SetStateRejectsStateNestedPastMaxDepth) {
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").withMaxJsonDepth(10).build();
    agent->setState({{"kept", 1}});

    expectSuppliedStateRejected([&] { agent->setState(nlohmann::json::parse(nestedArrays(11))); }, 10, "setState()");
    EXPECT_EQ(agent->state(), (nlohmann::json{{"kept", 1}})) << "rejected state must not replace the current one";

    // The agent still works: state at the limit is accepted and patched.
    agent->setState({{"a", nlohmann::json::parse(nestedArrays(9))}});
    const DepthRun run = runEventsOnAgent(*agent, {kShallowStateDelta});
    EXPECT_TRUE(run.success) << run.error;
    EXPECT_EQ(run.state.value("flag", false), true);
    EXPECT_EQ(testJsonDepth(run.state), 10u);
}

// Arrays nested @p depth levels, built with moves only, so building the value
// does not recurse. Copying it does: nlohmann::json's copy constructor recurses
// once per level.
static nlohmann::json deepArraysValue(size_t depth) {
    nlohmann::json value = nlohmann::json::array();
    for (size_t i = 1; i < depth; ++i) {
        nlohmann::json wrapper = nlohmann::json::array();
        wrapper.push_back(std::move(value));
        value = std::move(wrapper);
    }
    return value;
}

TEST(HttpAgentTest, WithInitialStateRejectsStatePastHardCapBeforeBuild) {
    // The hard cap is checked when the state is supplied, before the builder
    // keeps a copy; build() is never reached.
    expectSuppliedStateRejected(
        [] {
            auto builder = HttpAgent::builder().withUrl("http://mock-host/run");
            builder.withInitialState(nlohmann::json::parse(nestedArrays(HttpAgent::kMaxAllowedJsonDepth + 1)));
        },
        HttpAgent::kMaxAllowedJsonDepth, "withInitialState()");
    // A state within the hard cap is kept, and build() applies the configured limit.
    auto builder = HttpAgent::builder().withUrl("http://mock-host/run");
    EXPECT_NO_THROW(builder.withInitialState(nlohmann::json::parse(nestedArrays(HttpAgent::kMaxAllowedJsonDepth))));
    expectSuppliedStateRejected([&] { builder.build(); }, HttpAgent::kDefaultMaxJsonDepth, "withInitialState()");
}

// A state far deeper than any limit is rejected before it is copied. Run in a
// child process: a copy taken before the check overflows the stack, and the
// death test then fails ("died by signal") instead of the test binary.
TEST(HttpAgentDepthDeathTest, WithInitialStateRejectsDeepStateBeforeCopyingIt) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            const nlohmann::json deep = deepArraysValue(1000000);
            auto builder = HttpAgent::builder().withUrl("http://mock-host/run");
            try {
                builder.withInitialState(deep);
                exitWithOutcome("outcome=accepted");
            } catch (const AgentError& e) {
                exitWithOutcome("outcome=rejected message=" + e.message());
            }
        },
        ::testing::ExitedWithCode(0),
        "outcome=rejected message=Agent state from withInitialState.. exceeds maximum JSON nesting depth of 128");
}

TEST(HttpAgentDepthDeathTest, SetStateRejectsDeepStateBeforeCopyingIt) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            const nlohmann::json deep = deepArraysValue(1000000);
            auto agent = HttpAgent::builder().withUrl("http://mock-host/run").build();
            agent->setState({{"kept", 1}});
            try {
                agent->setState(deep);
                exitWithOutcome("outcome=accepted");
            } catch (const AgentError& e) {
                exitWithOutcome("outcome=rejected kept=" + agent->state().dump() + " message=" + e.message());
            }
        },
        ::testing::ExitedWithCode(0),
        "outcome=rejected kept=\\{\"kept\":1\\} message=Agent state from setState.. exceeds maximum JSON "
        "nesting depth of 64");
}

// RunAgentParams.state is a third way to supply state. runAgent() checks it
// against the configured limit before it copies it into the run input, and
// fails the run without sending a request.
TEST(HttpAgentTest, RunAgentRejectsParamsStateNestedPastMaxDepth) {
    auto mock = std::make_unique<MockHttpService>();
    MockHttpService* mockPtr = mock.get();
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").withMaxJsonDepth(10).build();
    agent->setHttpService(std::move(mock));

    RunAgentParams params;
    params.state = nlohmann::json::parse(nestedArrays(11));
    bool succeeded = false;
    std::string error;
    agent->runAgent(
        params, [&](const RunAgentResult&) { succeeded = true; }, [&](const std::string& e) { error = e; });

    EXPECT_FALSE(succeeded);
    // fullMessage(): a debug build appends a stack trace after the message.
    const std::string expected =
        "[Validation] Code: 10001 - Agent state from RunAgentParams.state exceeds maximum JSON nesting depth of 10";
    EXPECT_EQ(error.substr(0, expected.size()), expected) << error;
    EXPECT_TRUE(mockPtr->lastSseRequest.url.empty()) << "a rejected run must not send a request";
}

// Records the end of a run, for subscribers passed in RunAgentParams.
class RunEndRecorder : public IAgentSubscriber {
public:
    int failedCount = 0;
    int finalizedCount = 0;

    void onRunFailed(const AgentError&, const AgentSubscriberParams&) override { ++failedCount; }
    void onRunFinalized(const AgentSubscriberParams&) override { ++finalizedCount; }
};

// A per-run subscriber observes a run rejected for its state, as it observes
// any other failed run, and is not kept for the next run.
TEST(HttpAgentTest, RunAgentRejectedParamsStateNotifiesPerRunSubscribers) {
    auto mock = std::make_unique<MockHttpService>();
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").withMaxJsonDepth(10).build();
    agent->setHttpService(std::move(mock));
    auto agentLevel = std::make_shared<RunEndRecorder>();
    agent->subscribe(agentLevel);
    auto perRun = std::make_shared<RunEndRecorder>();

    RunAgentParams params;
    params.state = nlohmann::json::parse(nestedArrays(11));
    params.addSubscriber(perRun);
    agent->runAgent(params, nullptr, [](const std::string&) {});

    EXPECT_EQ(perRun->failedCount, 1) << "per-run subscriber must get onRunFailed";
    EXPECT_EQ(perRun->finalizedCount, 1) << "per-run subscriber must get onRunFinalized";
    EXPECT_EQ(agentLevel->failedCount, 1);
    EXPECT_EQ(agentLevel->finalizedCount, 1);

    // The per-run subscriber is removed after the rejected run.
    RunAgentParams again;
    again.state = nlohmann::json::parse(nestedArrays(11));
    agent->runAgent(again, nullptr, [](const std::string&) {});
    EXPECT_EQ(perRun->failedCount, 1) << "per-run subscriber must not outlive its run";
    EXPECT_EQ(agentLevel->failedCount, 2);
}

TEST(HttpAgentTest, RunAgentParamsWithStateRejectsStatePastHardCap) {
    RunAgentParams params;
    expectSuppliedStateRejected(
        [&] { params.withState(nlohmann::json::parse(nestedArrays(HttpAgent::kMaxAllowedJsonDepth + 1))); },
        HttpAgent::kMaxAllowedJsonDepth, "RunAgentParams::withState()");
    EXPECT_TRUE(params.state.is_null()) << "a rejected state must not be kept";
}

TEST(HttpAgentDepthDeathTest, RunAgentRejectsDeepParamsStateBeforeCopyingIt) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            auto mock = std::make_unique<MockHttpService>();
            MockHttpService* mockPtr = mock.get();
            auto agent = HttpAgent::builder().withUrl("http://mock-host/run").build();
            agent->setHttpService(std::move(mock));
            RunAgentParams params;
            params.state = deepArraysValue(1000000);
            std::string error = "none";
            agent->runAgent(params, nullptr, [&](const std::string& e) { error = e; });
            exitWithOutcome("outcome=" + std::string(mockPtr->lastSseRequest.url.empty() ? "unsent" : "sent") +
                            " error=" + error);
        },
        ::testing::ExitedWithCode(0),
        "outcome=unsent error=\\[Validation\\] Code: 10001 - Agent state from RunAgentParams.state exceeds "
        "maximum JSON nesting depth of 64");
}

TEST(HttpAgentDepthDeathTest, RunAgentParamsWithStateRejectsDeepStateBeforeCopyingIt) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            const nlohmann::json deep = deepArraysValue(1000000);
            RunAgentParams params;
            try {
                params.withState(deep);
                exitWithOutcome("outcome=accepted");
            } catch (const AgentError& e) {
                exitWithOutcome("outcome=rejected message=" + e.message());
            }
        },
        ::testing::ExitedWithCode(0),
        "outcome=rejected message=Agent state from RunAgentParams::withState.. exceeds maximum JSON nesting "
        "depth of 128");
}

// Returns a state of the given depth from onRunStarted, and a message list
// alongside it, so a rejected mutation can be shown to change nothing.
class DeepStateOnRunStartedSubscriber : public IAgentSubscriber {
public:
    explicit DeepStateOnRunStartedSubscriber(size_t depth) : m_depth(depth) {}

    AgentStateMutation onRunStarted(const RunStartedEvent&, const AgentSubscriberParams&) override {
        AgentStateMutation mutation;
        mutation.withMessages({Message::createWithId("sub1", MessageRole::User, "from subscriber")});
        mutation.withState({{"a", nlohmann::json::parse(nestedArrays(m_depth - 1))}});
        return mutation;
    }

private:
    size_t m_depth;
};

TEST(HttpAgentTest, RunAgentRejectsSubscriberStateNestedPastMaxDepth) {
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").withInitialState({{"kept", 1}}).build();
    agent->subscribe(std::make_shared<DeepStateOnRunStartedSubscriber>(65));

    const DepthRun run = runEventsOnAgent(*agent, {kShallowStateDelta});

    // The run fails on the subscriber's state, not on the shallow STATE_DELTA.
    EXPECT_FALSE(run.success);
    ASSERT_TRUE(run.failure.has_value()) << "run did not fail; onError text: " << run.error;
    EXPECT_EQ(run.failure->type(), ErrorType::Validation) << run.failure->what();
    EXPECT_EQ(run.failure->code(), ErrorCode::ValidationError) << run.failure->what();
    EXPECT_EQ(run.failure->message(), "Agent state from a subscriber mutation exceeds maximum JSON nesting depth of 64");
    EXPECT_EQ(run.state, (nlohmann::json{{"kept", 1}})) << "rejected mutation must not change state";
    EXPECT_TRUE(run.messages.empty()) << "rejected mutation must not change messages";
}

TEST(HttpAgentTest, RunAgentAcceptsSubscriberStateAtMaxDepth) {
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").build();
    agent->subscribe(std::make_shared<DeepStateOnRunStartedSubscriber>(64));

    const DepthRun run = runEventsOnAgent(*agent, {kShallowStateDelta});

    EXPECT_TRUE(run.success) << run.error;
    EXPECT_EQ(run.state.value("flag", false), true);
    EXPECT_EQ(testJsonDepth(run.state), 64u);
}

// ─── One rule on every path ──────────────────────────────────────────────────
//
// A state or activity value at exactly the limit is accepted on every path
// where a value enters the SDK, and one level more is rejected:
// Parse/ParseJsonError for a value from an SSE event, Validation/ValidationError
// for state the caller or a subscriber supplies. A rejection keeps the value
// that was there before. This holds for the default limit and for a configured
// one, however deep the event that carries the value.

struct ValuePathOutcome {
    bool accepted = false;
    std::optional<AgentError> error;
    size_t valueDepth = 0;  // depth of the stored state or activity content afterward
};

struct ValuePathCase {
    std::string name;
    std::function<ValuePathOutcome(size_t)> run;  // argument: depth of the value under test
    ErrorType rejectType;
    ErrorCode rejectCode;
    std::string rejectMessage;  // exact message of the rejection one level past the limit
    size_t keptDepth;           // value depth that a rejection must leave in place
};

static ValuePathOutcome outcomeOfRun(const DepthRun& run, size_t valueDepth) {
    ValuePathOutcome outcome;
    outcome.accepted = run.success && !run.failure.has_value();
    outcome.error = run.failure;
    outcome.valueDepth = valueDepth;
    return outcome;
}

// Depth of the content of message act1, or 0 when there is no such message.
static size_t activityDepthOrZero(const DepthRun& run) {
    return run.messages.size() == 1u ? testJsonDepth(nlohmann::json::parse(run.messages[0].content())) : 0u;
}

// JSON Pointer to the innermost object of nestedObjects(depth), plus "/x".
static std::string innermostMemberPath(size_t depth) {
    std::string path;
    for (size_t i = 1; i < depth; ++i) {
        path += "/a";
    }
    return path + "/x";
}

// MESSAGES_SNAPSHOT of activity message act1 whose content is @p content. The
// SDK keeps the content of a message as a string, so it is sent as one.
static std::string activityMessagesSnapshotEvent(const std::string& content) {
    return "{\"type\":\"MESSAGES_SNAPSHOT\",\"messages\":[" + activityMessageJson(nlohmann::json(content).dump()) +
           "]}";
}

// The cases for the builder default limit when @p configured is empty, and for
// withMaxJsonDepth(*configured) otherwise.
static std::vector<ValuePathCase> valuePathCases(std::optional<size_t> configured) {
    const size_t limit = configured.value_or(64);  // literal, so a changed default fails here
    const std::string limitText = " exceeds maximum JSON nesting depth of " + std::to_string(limit);
    const auto builder = [configured]() {
        auto b = HttpAgent::builder();
        b.withUrl("http://mock-host/run");
        if (configured) {
            b.withMaxJsonDepth(*configured);
        }
        return b;
    };
    return {
        {"STATE_SNAPSHOT",
         [configured](size_t d) {
             const DepthRun run = runDepthEvents({stateSnapshotEvent(nestedObjects(d))}, configured);
             return outcomeOfRun(run, testJsonDepth(run.state));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError, "Agent state from STATE_SNAPSHOT" + limitText, 1},
        {"ACTIVITY_SNAPSHOT",
         [configured](size_t d) {
             const DepthRun run =
                 runDepthEvents({activitySnapshotEvent(nestedObjects(d))}, configured, {emptyActivityMessage()});
             return outcomeOfRun(run, activityDepthOrZero(run));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError, "ActivitySnapshotEvent: content of message 'act1'" + limitText,
         1},
        {"MESSAGES_SNAPSHOT activity content",
         [configured](size_t d) {
             const DepthRun run = runDepthEvents({activityMessagesSnapshotEvent(nestedObjects(d))}, configured,
                                                 {emptyActivityMessage()});
             return outcomeOfRun(run, activityDepthOrZero(run));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError,
         "MessagesSnapshotEvent: content of activity message 'act1'" + limitText, 1},
        // A shallow payload that deepens the state the snapshot set by one level.
        {"STATE_DELTA result (deepens existing state)",
         [configured](size_t d) {
             const DepthRun run = runDepthEvents(
                 {stateSnapshotEvent(nestedObjects(d - 1)),
                  "{\"type\":\"STATE_DELTA\",\"delta\":[{\"op\":\"add\",\"path\":\"" + innermostMemberPath(d - 1) +
                      "\",\"value\":{}}]}"},
                 configured);
             return outcomeOfRun(run, testJsonDepth(run.state));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError, "Agent state after STATE_DELTA" + limitText, limit},
        // "/" names the whole document, so the value sits three levels inside
        // the payload: the event, the patch and the operation.
        {"STATE_DELTA result (replaces the root)",
         [configured](size_t d) {
             const DepthRun run = runDepthEvents({replaceStateRootEvent(nestedObjects(d))}, configured);
             return outcomeOfRun(run, testJsonDepth(run.state));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError, "Agent state after STATE_DELTA" + limitText, 1},
        {"ACTIVITY_DELTA result (deepens existing content)",
         [configured](size_t d) {
             const DepthRun run = runDepthEvents(
                 {activitySnapshotEvent(nestedObjects(d - 1)), addActivityEvent(innermostMemberPath(d - 1), "{}")},
                 configured);
             return outcomeOfRun(run, activityDepthOrZero(run));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError, "ActivityDeltaEvent: content of message 'act1'" + limitText,
         limit},
        {"ACTIVITY_DELTA result (replaces the root)",
         [configured](size_t d) {
             const DepthRun run = runDepthEvents({"{\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":"
                                                  "\"PLAN\",\"patch\":" +
                                                  replaceRootPatch(nestedObjects(d)) + "}"},
                                                 configured, {emptyActivityMessage()});
             return outcomeOfRun(run, activityDepthOrZero(run));
         },
         ErrorType::Parse, ErrorCode::ParseJsonError, "ActivityDeltaEvent: content of message 'act1'" + limitText,
         1},
        {"build() with withInitialState()",
         [builder](size_t d) {
             ValuePathOutcome outcome;
             try {
                 auto agent = builder().withInitialState(nlohmann::json::parse(nestedObjects(d))).build();
                 outcome.accepted = true;
                 outcome.valueDepth = testJsonDepth(agent->state());
             } catch (const AgentError& e) {
                 outcome.error = e;
             }
             return outcome;
         },
         ErrorType::Validation, ErrorCode::ValidationError, "Agent state from withInitialState()" + limitText, 0},
        {"setState()",
         [builder](size_t d) {
             ValuePathOutcome outcome;
             auto agent = builder().build();
             agent->setState({{"kept", 1}});
             try {
                 agent->setState(nlohmann::json::parse(nestedObjects(d)));
                 outcome.accepted = true;
             } catch (const AgentError& e) {
                 outcome.error = e;
             }
             outcome.valueDepth = testJsonDepth(agent->state());
             return outcome;
         },
         ErrorType::Validation, ErrorCode::ValidationError, "Agent state from setState()" + limitText, 1},
        {"subscriber mutation",
         [builder](size_t d) {
             auto agent = builder().withInitialState({{"kept", 1}}).build();
             agent->subscribe(std::make_shared<DeepStateOnRunStartedSubscriber>(d));
             const DepthRun run = runEventsOnAgent(*agent, {});
             return outcomeOfRun(run, testJsonDepth(run.state));
         },
         ErrorType::Validation, ErrorCode::ValidationError, "Agent state from a subscriber mutation" + limitText, 1},
    };
}

TEST(HttpAgentTest, EveryValuePathAcceptsTheLimitAndRejectsOneLevelPast) {
    for (const std::optional<size_t> configured : {std::optional<size_t>(), std::optional<size_t>(10)}) {
        const size_t limit = configured.value_or(64);
        for (const ValuePathCase& c : valuePathCases(configured)) {
            SCOPED_TRACE(c.name + ", limit " + std::to_string(limit));

            const ValuePathOutcome atLimit = c.run(limit);
            EXPECT_TRUE(atLimit.accepted) << "value at the limit was rejected: "
                                          << (atLimit.error ? atLimit.error->message() : std::string("(no error)"));
            EXPECT_EQ(atLimit.valueDepth, limit);

            const ValuePathOutcome pastLimit = c.run(limit + 1);
            EXPECT_FALSE(pastLimit.accepted) << "value one level past the limit was accepted";
            ASSERT_TRUE(pastLimit.error.has_value()) << "no error for a value one level past the limit";
            EXPECT_EQ(pastLimit.error->type(), c.rejectType) << pastLimit.error->what();
            EXPECT_EQ(pastLimit.error->code(), c.rejectCode) << pastLimit.error->what();
            EXPECT_EQ(pastLimit.error->message(), c.rejectMessage);
            EXPECT_EQ(pastLimit.valueDepth, c.keptDepth) << "a rejection must keep the value that was there";
        }
    }
}

// ─── Copy budget ─────────────────────────────────────────────────────────────
//
// A copy can double a document while it adds one level of nesting, so the
// depth limit alone lets a small patch build an exponentially large document.
// Every node that copy operations write counts against a budget of 1,000,000
// per run (literal, so a changed budget fails here), shared by STATE_DELTA and
// ACTIVITY_DELTA. A copy past it fails the run with a Parse/ParseJsonError.

// Number of JSON nodes in @p root, containers and scalars alike, counted
// without recursion.
static size_t testJsonNodes(const nlohmann::json& root) {
    size_t nodes = 0;
    std::vector<const nlohmann::json*> stack{&root};
    while (!stack.empty()) {
        const nlohmann::json* node = stack.back();
        stack.pop_back();
        ++nodes;
        if (node->is_structured()) {
            for (const auto& child : *node) {
                stack.push_back(&child);
            }
        }
    }
    return nodes;
}

// {"a":[0,0,...]} with 1000 zeros: 1002 nodes.
static std::string copySeedDocument() {
    std::string zeros;
    for (size_t i = 0; i < 1000; ++i) {
        zeros += i == 0 ? "0" : ",0";
    }
    return "{\"a\":[" + zeros + "]}";
}

static std::string stateDeltaEvent(const std::string& patch) {
    return "{\"type\":\"STATE_DELTA\",\"delta\":" + patch + "}";
}

static std::string activityDeltaEvent(const std::string& patch) {
    return "{\"type\":\"ACTIVITY_DELTA\",\"messageId\":\"act1\",\"activityType\":\"PLAN\",\"patch\":" + patch + "}";
}

// A patch of @p copies operations, each of which copies the whole document
// ("/" names the root) into a new member and so doubles it. On
// copySeedDocument(), 9 copies write 512,022 nodes and 10 write 1,025,046.
static std::string rootDoublingPatch(size_t copies) {
    std::string ops;
    for (size_t i = 1; i <= copies; ++i) {
        ops += (i == 1 ? "" : ",") + std::string("{\"op\":\"copy\",\"from\":\"/\",\"path\":\"/c") +
               std::to_string(i) + "\"}";
    }
    return "[" + ops + "]";
}

// A patch of @p copies operations that each copy "/a" over "/b". The document
// stays small, but every copy counts: on copySeedDocument(), where "/a" holds
// 1001 nodes, 600 copies write 600,600 nodes, past half the budget.
static std::string overwritingCopiesPatch(size_t copies) {
    std::string ops;
    for (size_t i = 0; i < copies; ++i) {
        ops += (i == 0 ? "" : ",") + std::string("{\"op\":\"copy\",\"from\":\"/a\",\"path\":\"/b\"}");
    }
    return "[" + ops + "]";
}

// Checks that @p run failed because its copies went past the budget.
static void expectCopyBudgetRejection(const DepthRun& run, const std::string& subject) {
    EXPECT_FALSE(run.success) << "the state grew to " << testJsonNodes(run.state) << " nodes";
    ASSERT_TRUE(run.failure.has_value()) << "run did not fail; onError text: " << run.error;
    EXPECT_EQ(run.failure->type(), ErrorType::Parse) << run.failure->what();
    EXPECT_EQ(run.failure->code(), ErrorCode::ParseJsonError) << run.failure->what();
    EXPECT_EQ(run.failure->message(),
              subject + ": copy operations in this run exceed the budget of 1000000 copied JSON nodes");
}

TEST(HttpAgentTest, RunAgentRejectsRootCopiesPastTheCopyBudget) {
    const std::string seed = copySeedDocument();

    DepthRun small = runDepthEvents(
        {stateSnapshotEvent(seed), stateDeltaEvent("[{\"op\":\"copy\",\"from\":\"/a\",\"path\":\"/b\"}]")});
    EXPECT_TRUE(small.success) << small.error;
    EXPECT_EQ(small.state.value("b", nlohmann::json()), nlohmann::json::parse(seed)["a"]);

    // About 2 KB of snapshot and 0.4 KB of delta would build 1,026,048 nodes.
    DepthRun past = runDepthEvents({stateSnapshotEvent(seed), stateDeltaEvent(rootDoublingPatch(10))});
    expectCopyBudgetRejection(past, "Agent state after STATE_DELTA");
    // Compared without EXPECT_EQ, which would print a state of a million nodes.
    EXPECT_TRUE(past.state == nlohmann::json::parse(seed))
        << "a rejected delta must not change the state; it has " << testJsonNodes(past.state) << " nodes";
}

TEST(HttpAgentTest, RunAgentRejectsAlternatingCopiesPastTheCopyBudget) {
    // No operation copies an ancestor of its path: each copies one member into
    // a new member of the other, so both grow like Fibonacci numbers. 14
    // copies write 988,581 nodes; the 15th takes them to 1,600,178.
    std::string ops;
    for (size_t i = 1; i <= 15; ++i) {
        const std::string from = i % 2 == 1 ? "a" : "b";
        const std::string to = i % 2 == 1 ? "b" : "a";
        ops += (i == 1 ? "" : ",") + std::string("{\"op\":\"copy\",\"from\":\"/") + from + "\",\"path\":\"/" + to +
               "/k" + std::to_string(i) + "\"}";
    }
    const std::string seed = "{\"a\":" + copySeedDocument() + ",\"b\":{}}";

    DepthRun past = runDepthEvents({stateSnapshotEvent(seed), stateDeltaEvent("[" + ops + "]")});
    expectCopyBudgetRejection(past, "Agent state after STATE_DELTA");
    EXPECT_TRUE(past.state == nlohmann::json::parse(seed))
        << "a rejected delta must not change the state; it has " << testJsonNodes(past.state) << " nodes";
}

TEST(HttpAgentTest, RunAgentCopyBudgetIsSharedByStateAndActivityDeltas) {
    // The copies of the state and those of an activity's content are each
    // within the budget, and past it together.
    const std::string seed = copySeedDocument();
    DepthRun run = runDepthEvents({stateSnapshotEvent(seed), stateDeltaEvent(overwritingCopiesPatch(600)),
                                   activitySnapshotEvent(seed), activityDeltaEvent(overwritingCopiesPatch(600))});

    expectCopyBudgetRejection(run, "ActivityDeltaEvent: content of message 'act1'");
    EXPECT_TRUE(run.state.contains("b")) << "the state delta stays applied";
    ASSERT_EQ(run.messages.size(), 1u);
    EXPECT_EQ(nlohmann::json::parse(run.messages[0].content()), nlohmann::json::parse(seed))
        << "a rejected delta must not change the content";
}

// {"s":"xx..."} with a string of 1 MiB: one copy of "/s" costs 1 MiB + 2
// bytes of the copy size budget of 16 MiB (literal, so a changed budget fails
// here), and one node of the node budget.
static std::string largeStringSeedDocument() {
    return "{\"s\":\"" + std::string(1u << 20, 'x') + "\"}";
}

// A patch of @p copies operations that copy "/s" into "/c1", "/c2", ...
static std::string largeStringCopiesPatch(size_t copies) {
    std::string ops;
    for (size_t i = 1; i <= copies; ++i) {
        ops += (i == 1 ? "" : ",") + std::string("{\"op\":\"copy\",\"from\":\"/s\",\"path\":\"/c") +
               std::to_string(i) + "\"}";
    }
    return "[" + ops + "]";
}

// Checks that @p run failed because its copies went past the copy size budget.
static void expectCopySizeBudgetRejection(const DepthRun& run, const std::string& subject) {
    EXPECT_FALSE(run.success) << "the state grew to " << run.state.dump().size() << " bytes";
    ASSERT_TRUE(run.failure.has_value()) << "run did not fail; onError text: " << run.error;
    EXPECT_EQ(run.failure->type(), ErrorType::Parse) << run.failure->what();
    EXPECT_EQ(run.failure->code(), ErrorCode::ParseJsonError) << run.failure->what();
    EXPECT_EQ(run.failure->message(), subject + ": JSON Patch copy size budget exceeded");
}

TEST(HttpAgentTest, RunAgentRejectsStringCopiesPastTheCopySizeBudget) {
    // About 1 MiB of snapshot and 0.7 KB of delta would build 17 MiB of state
    // with 17 nodes.
    const std::string seed = largeStringSeedDocument();
    DepthRun past = runDepthEvents({stateSnapshotEvent(seed), stateDeltaEvent(largeStringCopiesPatch(16))});
    expectCopySizeBudgetRejection(past, "Agent state after STATE_DELTA");
    EXPECT_TRUE(past.state == nlohmann::json::parse(seed)) << "a rejected delta must not change the state";
}

TEST(HttpAgentTest, RunAgentCopySizeBudgetStartsOverOnlyWhenTheClientStartsARun) {
    // 9 copies of 1 MiB are past half of the 16 MiB budget.
    const std::vector<std::string> pastHalfBudget = {stateSnapshotEvent(largeStringSeedDocument()),
                                                     stateDeltaEvent(largeStringCopiesPatch(9))};
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").build();

    // RUN_STARTED from the server does not start a new budget.
    std::vector<std::string> twoServerRuns = pastHalfBudget;
    twoServerRuns.push_back("{\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}");
    twoServerRuns.push_back("{\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r2\"}");
    twoServerRuns.insert(twoServerRuns.end(), pastHalfBudget.begin(), pastHalfBudget.end());
    expectCopySizeBudgetRejection(runEventsOnAgent(*agent, twoServerRuns), "Agent state after STATE_DELTA");

    // runAgent() does, even after a run that used the whole budget.
    const DepthRun next = runEventsOnAgent(*agent, pastHalfBudget);
    EXPECT_TRUE(next.success) << next.error;
}

TEST(HttpAgentTest, RunAgentCopyBudgetStartsOverOnlyWhenTheClientStartsARun) {
    const std::vector<std::string> pastHalfBudget = {stateSnapshotEvent(copySeedDocument()),
                                                     stateDeltaEvent(overwritingCopiesPatch(600))};
    auto agent = HttpAgent::builder().withUrl("http://mock-host/run").build();

    // RUN_STARTED does not start a new budget: the server sends it, as often
    // as it likes.
    std::vector<std::string> twoServerRuns = pastHalfBudget;
    twoServerRuns.push_back("{\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}");
    twoServerRuns.push_back("{\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r2\"}");
    twoServerRuns.insert(twoServerRuns.end(), pastHalfBudget.begin(), pastHalfBudget.end());
    expectCopyBudgetRejection(runEventsOnAgent(*agent, twoServerRuns), "Agent state after STATE_DELTA");

    // runAgent() does, even after a run that used the whole budget.
    const DepthRun next = runEventsOnAgent(*agent, pastHalfBudget);
    EXPECT_TRUE(next.success) << next.error;
}
