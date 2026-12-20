/**
 * @file test_redirects.cpp
 * @brief Redirect handling tests against real loopback HTTP servers.
 *
 * The client follows a redirect only when the target has the same origin as the
 * original request (or is the same host upgraded from http to https), for at most
 * five hops. Other redirects end the run through the normal error path.
 */

#include <gtest/gtest.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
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

bool hasHeader(const RecordedRequest& req, const std::string& line) {
    return req.headers.find("\r\n" + line + "\r\n") != std::string::npos;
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

// Checks that the run ended with a refused redirect: a Network error with
// code NetworkInvalidResponse whose message names the redirect.
void expectRedirectRefused(const RunOutcome& outcome) {
    EXPECT_FALSE(outcome.success);
    ASSERT_TRUE(outcome.error);
    ASSERT_TRUE(outcome.failure.has_value()) << outcome.errorMessage;
    EXPECT_EQ(outcome.failure->type(), ErrorType::Network) << outcome.failure->what();
    EXPECT_EQ(outcome.failure->code(), ErrorCode::NetworkInvalidResponse) << outcome.failure->what();
    EXPECT_NE(outcome.failure->message().find("redirect"), std::string::npos) << outcome.failure->message();
}

// A loopback port with no listener: connections to it are refused.
int closedLoopbackPort() {
    int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        ::close(fd);
        throw std::runtime_error("bind failed");
    }
    socklen_t len = sizeof(addr);
    ::getsockname(fd, reinterpret_cast<sockaddr*>(&addr), &len);
    ::close(fd);
    return ntohs(addr.sin_port);
}

}  // namespace

TEST(RedirectTest, CrossOriginRedirectIsRefusedAndTargetReceivesNothing) {
    LoopbackServer serverB([](const RecordedRequest&) { return sseOk(); });
    const std::string target = serverB.origin() + "/run?token=secret";
    LoopbackServer serverA([&](const RecordedRequest&) { return redirectTo(307, target); });

    RunOutcome outcome = runAgainst(serverA.origin() + "/run");

    ASSERT_EQ(serverA.requests().size(), 1u);
    EXPECT_EQ(serverB.requests().size(), 0u) << "cross-origin target must receive no request";
    for (const auto& req : serverB.requests()) {
        EXPECT_FALSE(hasHeader(req, "X-Api-Key: K"));
        EXPECT_TRUE(req.body.empty()) << "target received body: " << req.body;
    }
    expectRedirectRefused(outcome);
    EXPECT_NE(outcome.errorMessage.find(serverB.origin()), std::string::npos) << outcome.errorMessage;
    EXPECT_EQ(outcome.errorMessage.find("token=secret"), std::string::npos) << outcome.errorMessage;
    EXPECT_EQ(outcome.errorMessage.find("/run"), std::string::npos) << outcome.errorMessage;
}

TEST(RedirectTest, SameOrigin308IsFollowedWithMethodBodyAndHeaders) {
    LoopbackServer server([](const RecordedRequest& req) {
        if (req.path == "/start") {
            return redirectTo(308, "/next");
        }
        return sseOk();
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    EXPECT_TRUE(outcome.success) << outcome.errorMessage;
    EXPECT_FALSE(outcome.error);
    auto reqs = server.requests();
    ASSERT_EQ(reqs.size(), 2u);
    EXPECT_EQ(reqs[1].path, "/next");
    EXPECT_EQ(reqs[1].method, "POST");
    EXPECT_TRUE(hasHeader(reqs[1], "X-Api-Key: K"));
    EXPECT_FALSE(reqs[0].body.empty());
    EXPECT_EQ(reqs[1].body, reqs[0].body);
}

TEST(RedirectTest, SameOrigin303BecomesGetWithoutBody) {
    LoopbackServer server([](const RecordedRequest& req) {
        if (req.path == "/start") {
            return redirectTo(303, "/next");
        }
        return sseOk();
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    EXPECT_TRUE(outcome.success) << outcome.errorMessage;
    auto reqs = server.requests();
    ASSERT_EQ(reqs.size(), 2u);
    EXPECT_EQ(reqs[1].method, "GET");
    EXPECT_TRUE(reqs[1].body.empty());
}

TEST(RedirectTest, SameOrigin302AfterPostBecomesGetWithoutBody) {
    LoopbackServer server([](const RecordedRequest& req) {
        if (req.path == "/start") {
            return redirectTo(302, "/next");
        }
        return sseOk();
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    EXPECT_TRUE(outcome.success) << outcome.errorMessage;
    auto reqs = server.requests();
    ASSERT_EQ(reqs.size(), 2u);
    EXPECT_EQ(reqs[1].method, "GET");
    EXPECT_TRUE(reqs[1].body.empty());
}

TEST(RedirectTest, MoreThanFiveHopsIsRefused) {
    std::atomic<int> hop{0};
    LoopbackServer server([&](const RecordedRequest&) {
        return redirectTo(307, "/hop" + std::to_string(++hop));
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    expectRedirectRefused(outcome);
    EXPECT_NE(outcome.failure->message().find("Too many redirects"), std::string::npos) << outcome.errorMessage;
    // Original request plus five followed redirects.
    EXPECT_EQ(server.requests().size(), 6u);
}

TEST(RedirectTest, SameHostDifferentPortIsRefused) {
    // Same scheme and host, another port: a different origin.
    LoopbackServer serverB([](const RecordedRequest&) { return sseOk(); });
    LoopbackServer serverA([&](const RecordedRequest&) {
        return redirectTo(307, "http://127.0.0.1:" + std::to_string(serverB.port()) + "/run");
    });

    RunOutcome outcome = runAgainst(serverA.origin() + "/run");

    expectRedirectRefused(outcome);
    EXPECT_NE(outcome.failure->message().find("Refused cross-origin redirect"), std::string::npos)
        << outcome.errorMessage;
    EXPECT_EQ(serverA.requests().size(), 1u);
    EXPECT_EQ(serverB.requests().size(), 0u) << "a different port must receive no request";
}

TEST(RedirectTest, HttpToHttpsUpgradeOnDifferentPortIsRefused) {
    // The http-to-https upgrade is allowed only on the same port. The other
    // port has no listener, so following the redirect would fail at transport
    // level instead of with a redirect refusal.
    const int otherPort = closedLoopbackPort();
    LoopbackServer server([&](const RecordedRequest&) {
        return redirectTo(307, "https://127.0.0.1:" + std::to_string(otherPort) + "/secure");
    });
    ASSERT_NE(server.port(), otherPort);

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    expectRedirectRefused(outcome);
    EXPECT_NE(outcome.failure->message().find("Refused cross-origin redirect"), std::string::npos)
        << outcome.errorMessage;
    EXPECT_EQ(server.requests().size(), 1u);
}

TEST(RedirectTest, SameHostDifferentSchemeDowngradeIsRefused) {
    // An http origin may move to https on the same host, but no other scheme change
    // is allowed. ftp on the same host and port is a different origin.
    LoopbackServer server([&](const RecordedRequest&) {
        return redirectTo(307, "ftp://127.0.0.1:" + std::to_string(server.port()) + "/x");
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    expectRedirectRefused(outcome);
    EXPECT_EQ(server.requests().size(), 1u);
}

TEST(RedirectTest, SameHostHttpToHttpsUpgradeIsAttempted) {
    // The https hop is allowed by the policy. No TLS listener exists, so the
    // follow-up attempt fails at the transport layer, not with a redirect refusal.
    LoopbackServer server([&](const RecordedRequest&) {
        return redirectTo(307, "https://127.0.0.1:" + std::to_string(server.port()) + "/secure");
    });

    RunOutcome outcome = runAgainst(server.origin() + "/start");

    EXPECT_FALSE(outcome.success);
    ASSERT_TRUE(outcome.error);
    EXPECT_EQ(outcome.errorMessage.find("redirect"), std::string::npos) << outcome.errorMessage;
}

TEST(RedirectTest, SendRequestRefusesCrossOriginRedirect) {
    LoopbackServer serverB([](const RecordedRequest&) {
        CannedResponse r;
        r.body = "{}";
        return r;
    });
    const std::string target = serverB.origin() + "/x?token=secret";
    LoopbackServer serverA([&](const RecordedRequest&) { return redirectTo(307, target); });

    HttpService service;
    HttpRequest request;
    request.url = serverA.origin() + "/x";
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
    EXPECT_NE(failure->message().find("Refused cross-origin redirect"), std::string::npos) << errorMessage;
    EXPECT_NE(errorMessage.find("redirect"), std::string::npos) << errorMessage;
    EXPECT_EQ(errorMessage.find("token=secret"), std::string::npos) << errorMessage;
    EXPECT_EQ(serverB.requests().size(), 0u);
}
