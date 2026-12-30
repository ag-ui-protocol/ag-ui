/**
 * @file test_redirects.cpp
 * @brief Redirect handling tests against real loopback HTTP servers.
 *
 * The client follows no redirects. Any 3xx response ends the request with a
 * Network / NetworkInvalidResponse error that names only the status and the
 * origin of the request, after exactly one request.
 */

#include <gtest/gtest.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "agent/http_agent.h"
#include "core/error.h"
#include "core/subscriber.h"
#include "http/http_service.h"

using namespace agui;

namespace {

struct RecordedRequest {
    std::string method;
    std::string path;
    std::string headers;  // raw header block, lower-cased names kept as sent
    std::string body;
};

struct CannedResponse {
    int status = 200;
    std::string reason = "OK";
    std::vector<std::pair<std::string, std::string>> headers;
    std::string body;
    // When non-zero, the status line and headers are flushed at once and the
    // body follows after this delay.
    int bodyDelayMs = 0;
};

// Minimal HTTP/1.1 server on 127.0.0.1 with an ephemeral port. Each connection
// serves one request and closes.
class LoopbackServer {
public:
    using Handler = std::function<CannedResponse(const RecordedRequest&)>;

    explicit LoopbackServer(Handler handler) : m_handler(std::move(handler)) {
        m_fd = ::socket(AF_INET, SOCK_STREAM, 0);
        int one = 1;
        ::setsockopt(m_fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        if (::bind(m_fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
            throw std::runtime_error("bind failed");
        }
        socklen_t len = sizeof(addr);
        ::getsockname(m_fd, reinterpret_cast<sockaddr*>(&addr), &len);
        m_port = ntohs(addr.sin_port);
        ::listen(m_fd, 16);
        m_thread = std::thread([this]() { serve(); });
    }

    ~LoopbackServer() {
        m_stop = true;
        ::shutdown(m_fd, SHUT_RDWR);
        ::close(m_fd);
        if (m_thread.joinable()) {
            m_thread.join();
        }
    }

    int port() const { return m_port; }
    std::string origin() const { return "http://127.0.0.1:" + std::to_string(m_port); }

    std::vector<RecordedRequest> requests() {
        std::lock_guard<std::mutex> lock(m_mutex);
        return m_requests;
    }

private:
    void serve() {
        while (!m_stop) {
            int client = ::accept(m_fd, nullptr, nullptr);
            if (client < 0) {
                return;
            }
            handleClient(client);
            ::close(client);
        }
    }

    void handleClient(int client) {
        std::string data;
        char buf[4096];
        size_t headerEnd = std::string::npos;
        while (headerEnd == std::string::npos) {
            ssize_t n = ::recv(client, buf, sizeof(buf), 0);
            if (n <= 0) {
                return;
            }
            data.append(buf, static_cast<size_t>(n));
            headerEnd = data.find("\r\n\r\n");
        }

        RecordedRequest req;
        std::string head = data.substr(0, headerEnd);
        size_t sp1 = head.find(' ');
        size_t sp2 = head.find(' ', sp1 + 1);
        req.method = head.substr(0, sp1);
        req.path = head.substr(sp1 + 1, sp2 - sp1 - 1);
        req.headers = head;

        size_t contentLength = 0;
        std::string lower = head;
        for (auto& c : lower) {
            c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        }
        size_t clPos = lower.find("\r\ncontent-length:");
        if (clPos != std::string::npos) {
            contentLength = std::stoul(lower.substr(clPos + 17));
        }
        req.body = data.substr(headerEnd + 4);
        while (req.body.size() < contentLength) {
            ssize_t n = ::recv(client, buf, sizeof(buf), 0);
            if (n <= 0) {
                break;
            }
            req.body.append(buf, static_cast<size_t>(n));
        }

        {
            std::lock_guard<std::mutex> lock(m_mutex);
            m_requests.push_back(req);
        }

        CannedResponse resp = m_handler(req);
        std::string out = "HTTP/1.1 " + std::to_string(resp.status) + " " + resp.reason + "\r\n";
        for (const auto& [k, v] : resp.headers) {
            out += k + ": " + v + "\r\n";
        }
        out += "Content-Length: " + std::to_string(resp.body.size()) + "\r\n";
        out += "Connection: close\r\n\r\n";
        if (resp.bodyDelayMs > 0) {
            ::send(client, out.data(), out.size(), 0);
            std::this_thread::sleep_for(std::chrono::milliseconds(resp.bodyDelayMs));
            // The client may have closed the connection already.
            ::send(client, resp.body.data(), resp.body.size(), MSG_NOSIGNAL);
            return;
        }
        out += resp.body;
        ::send(client, out.data(), out.size(), 0);
    }

    Handler m_handler;
    int m_fd = -1;
    int m_port = 0;
    std::atomic<bool> m_stop{false};
    std::thread m_thread;
    std::mutex m_mutex;
    std::vector<RecordedRequest> m_requests;
};

const std::string kSseBody =
    "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n"
    "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n";

CannedResponse sseOk() {
    CannedResponse r;
    r.headers = {{"Content-Type", "text/event-stream"}};
    r.body = kSseBody;
    return r;
}

CannedResponse redirectTo(int status, const std::string& location) {
    CannedResponse r;
    r.status = status;
    r.reason = "Redirect";
    r.headers = {{"Location", location}};
    r.body = "moved";
    return r;
}

struct RunOutcome {
    bool success = false;
    bool error = false;
    std::string errorMessage;
    std::optional<AgentError> failure;  // error passed to IAgentSubscriber::onRunFailed
};

class RunFailureRecorder : public IAgentSubscriber {
public:
    std::optional<AgentError> failure;

    void onRunFailed(const AgentError& error, const AgentSubscriberParams&) override { failure = error; }
};

RunOutcome runAgainst(const std::string& url) {
    auto agent = HttpAgent::builder()
                     .withUrl(url)
                     .withHeader("X-Api-Key", "K")
                     .withAgentId(AgentId("redirect_agent"))
                     .withTimeout(5)
                     .build();
    auto recorder = std::make_shared<RunFailureRecorder>();
    agent->subscribe(recorder);
    RunOutcome outcome;
    RunAgentParams params;
    params.threadId = "t1";
    params.runId = "r1";
    agent->runAgent(
        params, [&](const RunAgentResult&) { outcome.success = true; },
        [&](const std::string& msg) {
            outcome.error = true;
            outcome.errorMessage = msg;
        });
    outcome.failure = recorder->failure;
    return outcome;
}

std::string refusal(int status, const std::string& origin) {
    return "Refused a " + std::to_string(status) + " redirect from " + origin +
           ": redirects are not followed; configure the final URL instead";
}

// Checks that the run ended with the refusal of a `status` redirect from
// `origin`: a Network error with code NetworkInvalidResponse.
void expectRedirectRefused(const RunOutcome& outcome, int status, const std::string& origin) {
    EXPECT_FALSE(outcome.success);
    ASSERT_TRUE(outcome.error);
    ASSERT_TRUE(outcome.failure.has_value()) << outcome.errorMessage;
    EXPECT_EQ(outcome.failure->type(), ErrorType::Network) << outcome.failure->what();
    EXPECT_EQ(outcome.failure->code(), ErrorCode::NetworkInvalidResponse) << outcome.failure->what();
    EXPECT_EQ(outcome.failure->message(), refusal(status, origin));
}

}  // namespace

TEST(RedirectTest, SameOriginRedirectIsRefusedAfterOneRequest) {
    for (int status : {301, 302, 303, 307, 308}) {
        SCOPED_TRACE(status);
        LoopbackServer server([status](const RecordedRequest& req) {
            if (req.path == "/start") {
                return redirectTo(status, "/next");
            }
            return sseOk();
        });

        RunOutcome outcome = runAgainst(server.origin() + "/start");

        expectRedirectRefused(outcome, status, server.origin());
        auto reqs = server.requests();
        ASSERT_EQ(reqs.size(), 1u);
        EXPECT_EQ(reqs[0].path, "/start");
        EXPECT_EQ(reqs[0].method, "POST");
    }
}

TEST(RedirectTest, CrossOriginRedirectIsRefusedAndTargetReceivesNothing) {
    LoopbackServer serverB([](const RecordedRequest&) { return sseOk(); });
    const std::string target = serverB.origin() + "/run?token=secret";
    LoopbackServer serverA([&](const RecordedRequest&) { return redirectTo(307, target); });

    RunOutcome outcome = runAgainst(serverA.origin() + "/run?key=hidden");

    expectRedirectRefused(outcome, 307, serverA.origin());
    EXPECT_EQ(serverA.requests().size(), 1u);
    EXPECT_EQ(serverB.requests().size(), 0u) << "cross-origin target must receive no request";
    EXPECT_EQ(outcome.errorMessage.find(serverB.origin()), std::string::npos) << outcome.errorMessage;
    EXPECT_EQ(outcome.errorMessage.find("secret"), std::string::npos) << outcome.errorMessage;
    EXPECT_EQ(outcome.errorMessage.find("hidden"), std::string::npos) << outcome.errorMessage;
}

TEST(RedirectTest, SameHostHttpToHttpsUpgradeIsRefused) {
    LoopbackServer server([&](const RecordedRequest&) {
        return redirectTo(301, "https://127.0.0.1:" + std::to_string(server.port()) + "/secure");
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    expectRedirectRefused(outcome, 301, server.origin());
    EXPECT_EQ(server.requests().size(), 1u);
}

TEST(RedirectTest, RedirectStatusWithoutLocationIsRefused) {
    LoopbackServer server([](const RecordedRequest&) {
        CannedResponse r;
        r.status = 300;
        r.reason = "Multiple Choices";
        return r;
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    expectRedirectRefused(outcome, 300, server.origin());
    EXPECT_EQ(server.requests().size(), 1u);
}

TEST(RedirectTest, RunWithoutRedirectCompletes) {
    LoopbackServer server([](const RecordedRequest&) { return sseOk(); });

    RunOutcome outcome = runAgainst(server.origin() + "/run");

    EXPECT_TRUE(outcome.success) << outcome.errorMessage;
    EXPECT_EQ(server.requests().size(), 1u);
}

TEST(RedirectTest, SendRequestRefusesSameOriginRedirect) {
    LoopbackServer server([](const RecordedRequest& req) {
        if (req.path == "/x") {
            return redirectTo(307, "/y?token=secret");
        }
        CannedResponse r;
        r.body = "{}";
        return r;
    });

    HttpService service;
    HttpRequest request;
    request.url = server.origin() + "/x";
    request.method = HttpMethod::POST;
    request.headers["X-Api-Key"] = "K";
    request.body = "{\"a\":1}";
    request.timeoutMs = 5000;

    bool gotResponse = false;
    std::string errorMessage;
    std::optional<AgentError> failure;
    service.sendRequest(
        request, [&](const HttpResponse&) { gotResponse = true; },
        [&](const AgentError& e) {
            errorMessage = e.fullMessage();
            failure = e;
        });

    EXPECT_FALSE(gotResponse);
    ASSERT_TRUE(failure.has_value());
    EXPECT_EQ(failure->type(), ErrorType::Network) << errorMessage;
    EXPECT_EQ(failure->code(), ErrorCode::NetworkInvalidResponse) << errorMessage;
    EXPECT_EQ(failure->message(), refusal(307, server.origin()));
    EXPECT_EQ(errorMessage.find("secret"), std::string::npos) << errorMessage;
    EXPECT_EQ(server.requests().size(), 1u);
}

// The redirect is refused from its status line. The headers arrive at once and
// the body only after the request timeout: a client that waited for the body
// would time out (NetworkError) instead of refusing the redirect.
TEST(RedirectTest, SendRequestRefusesRedirectBeforeReadingDelayedBody) {
    LoopbackServer server([](const RecordedRequest&) {
        CannedResponse r = redirectTo(307, "/next");
        r.body = "ok";
        r.bodyDelayMs = 850;
        return r;
    });

    HttpService service;
    HttpRequest request;
    request.url = server.origin() + "/x";
    request.method = HttpMethod::POST;
    request.body = "{}";
    request.timeoutMs = 350;

    bool gotResponse = false;
    std::optional<AgentError> failure;
    const auto start = std::chrono::steady_clock::now();
    service.sendRequest(
        request, [&](const HttpResponse&) { gotResponse = true; },
        [&](const AgentError& e) { failure = e; });
    const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                               std::chrono::steady_clock::now() - start)
                               .count();

    EXPECT_FALSE(gotResponse);
    ASSERT_TRUE(failure.has_value());
    EXPECT_EQ(failure->type(), ErrorType::Network) << failure->what();
    EXPECT_EQ(failure->code(), ErrorCode::NetworkInvalidResponse) << failure->what();
    EXPECT_EQ(failure->message(), refusal(307, server.origin()));
    EXPECT_LT(elapsedMs, 350) << "the call waited for the body";
    EXPECT_EQ(server.requests().size(), 1u);
}

// Same for the SSE run: the refusal comes from the status line, not after the
// delayed body arrives.
TEST(RedirectTest, RunRefusesRedirectBeforeReadingDelayedBody) {
    LoopbackServer server([](const RecordedRequest&) {
        CannedResponse r = redirectTo(307, "/next");
        r.bodyDelayMs = 850;
        return r;
    });

    const auto start = std::chrono::steady_clock::now();
    RunOutcome outcome = runAgainst(server.origin() + "/start");
    const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                               std::chrono::steady_clock::now() - start)
                               .count();

    expectRedirectRefused(outcome, 307, server.origin());
    EXPECT_LT(elapsedMs, 850) << "the run waited for the body";
    EXPECT_EQ(server.requests().size(), 1u);
}

namespace {

// Sets an environment variable (or unsets it, for nullopt) for the lifetime of
// the guard, and restores the previous value afterwards.
class ScopedEnv {
public:
    ScopedEnv(const char* name, const std::optional<std::string>& value) : m_name(name) {
        if (const char* previous = std::getenv(name)) {
            m_previous = previous;
        }
        if (value) {
            ::setenv(name, value->c_str(), 1);
        } else {
            ::unsetenv(name);
        }
    }
    ~ScopedEnv() {
        if (m_previous) {
            ::setenv(m_name.c_str(), m_previous->c_str(), 1);
        } else {
            ::unsetenv(m_name.c_str());
        }
    }
    ScopedEnv(const ScopedEnv&) = delete;
    ScopedEnv& operator=(const ScopedEnv&) = delete;

private:
    std::string m_name;
    std::optional<std::string> m_previous;
};

// Checks a failure caused by an HTTPS proxy that answered CONNECT with 302: the
// request is refused, the error names the proxy's CONNECT status, and it does
// not blame the origin the request was for.
void expectProxyConnectRefused(const std::optional<AgentError>& failure, const std::string& errorMessage) {
    ASSERT_TRUE(failure.has_value()) << errorMessage;
    EXPECT_EQ(failure->type(), ErrorType::Network) << errorMessage;
    EXPECT_EQ(failure->message().find("redirect from"), std::string::npos) << errorMessage;
    EXPECT_EQ(failure->message().find("agent.example"), std::string::npos) << errorMessage;
    EXPECT_NE(failure->message().find("proxy CONNECT returned status 302"), std::string::npos) << errorMessage;
}

}  // namespace

// libcurl takes an HTTPS proxy from the environment. A 3xx answer from that
// proxy to CONNECT is a proxy failure, not a redirect from the origin.
TEST(RedirectTest, ProxyConnectRedirectIsNotBlamedOnTheOrigin) {
    LoopbackServer proxy([](const RecordedRequest& req) {
        if (req.method == "CONNECT") {
            return redirectTo(302, "http://portal.example/login");
        }
        return sseOk();
    });
    ScopedEnv httpsProxy("https_proxy", proxy.origin());
    ScopedEnv httpsProxyUpper("HTTPS_PROXY", proxy.origin());
    ScopedEnv noProxy("no_proxy", std::nullopt);
    ScopedEnv noProxyUpper("NO_PROXY", std::nullopt);

    RunOutcome outcome = runAgainst("https://agent.example/run?key=hidden");
    EXPECT_FALSE(outcome.success);
    EXPECT_TRUE(outcome.error);
    expectProxyConnectRefused(outcome.failure, outcome.errorMessage);

    HttpService service;
    HttpRequest request;
    request.url = "https://agent.example/x";
    request.method = HttpMethod::POST;
    request.body = "{}";
    request.timeoutMs = 5000;
    bool gotResponse = false;
    std::string errorMessage;
    std::optional<AgentError> failure;
    service.sendRequest(
        request, [&](const HttpResponse&) { gotResponse = true; },
        [&](const AgentError& e) {
            errorMessage = e.fullMessage();
            failure = e;
        });
    EXPECT_FALSE(gotResponse);
    expectProxyConnectRefused(failure, errorMessage);

    const auto reqs = proxy.requests();
    ASSERT_EQ(reqs.size(), 2u);
    for (const auto& req : reqs) {
        EXPECT_EQ(req.method, "CONNECT");
        EXPECT_EQ(req.path, "agent.example:443");
    }
}
