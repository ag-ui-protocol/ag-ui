/**
 * @file test_http_service.cpp
 * @brief HttpService tests for callbacks that end the life of the service.
 *
 * A use after free does not always crash, so run these tests in an
 * AddressSanitizer build (-fsanitize=address) as well, where it always fails.
 * Each scenario runs in a child process (a gtest death test), so a crash fails
 * its assertion instead of the test binary.
 */

#include <gtest/gtest.h>

#include <arpa/inet.h>
#include <dlfcn.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cstdio>
#include <cstdlib>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>

#include "agent/http_agent.h"
#include "core/error.h"
#include "http/http_service.h"

using namespace agui;

namespace {

// Header line whose curl_slist_append fails, as on an allocation failure;
// empty for none.
std::string g_failingHeader;

}  // namespace

// Replaces libcurl's curl_slist_append for the SDK, which is linked into this
// binary: it returns NULL, as libcurl does when it cannot allocate (leaving the
// list as it was), for g_failingHeader, and forwards every other call.
extern "C" struct curl_slist* curl_slist_append(struct curl_slist* list, const char* data) {
    using AppendFunction = struct curl_slist* (*)(struct curl_slist*, const char*);
    static const auto realAppend = reinterpret_cast<AppendFunction>(::dlsym(RTLD_NEXT, "curl_slist_append"));
    if (realAppend == nullptr) {
        std::fprintf(stderr, "dlsym(RTLD_NEXT, \"curl_slist_append\") failed: %s\n", ::dlerror());
        std::abort();
    }
    if (!g_failingHeader.empty() && g_failingHeader == data) {
        return nullptr;
    }
    return realAppend(list, data);
}

namespace {

// Death tests use the "threadsafe" style, which runs the child by re-running
// the test binary instead of forking a process that may have started threads.
// GTEST_FLAG_SET exists from GoogleTest 1.12.0; older versions, down to the
// 1.10.0 that the README supports, set a flag through GTEST_FLAG().
void useThreadsafeDeathTests() {
#ifdef GTEST_FLAG_SET
    GTEST_FLAG_SET(death_test_style, "threadsafe");
#else
    ::testing::GTEST_FLAG(death_test_style) = "threadsafe";
#endif
}

[[noreturn]] void exitWithOutcome(const std::string& outcome) {
    std::fprintf(stderr, "%s\n", outcome.c_str());
    std::fflush(stderr);
    std::_Exit(0);
}

// A URL that libcurl refuses at once, before it sends anything.
const std::string kUnsupportedUrl = "unsupported-scheme://agent.example/run";

// Serves one HTTP/1.1 response with a complete SSE run to the first client
// that connects to 127.0.0.1 on an ephemeral port, then closes.
class OneRunServer {
public:
    OneRunServer() {
        m_fd = ::socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        if (::bind(m_fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 || ::listen(m_fd, 1) != 0) {
            throw std::runtime_error("loopback server: bind or listen failed");
        }
        socklen_t len = sizeof(addr);
        ::getsockname(m_fd, reinterpret_cast<sockaddr*>(&addr), &len);
        m_port = ntohs(addr.sin_port);
        m_thread = std::thread([this]() { serveOne(); });
    }

    ~OneRunServer() {
        ::shutdown(m_fd, SHUT_RDWR);
        ::close(m_fd);
        m_thread.join();
    }

    std::string url() const { return "http://127.0.0.1:" + std::to_string(m_port) + "/run"; }

private:
    void serveOne() {
        const int client = ::accept(m_fd, nullptr, nullptr);
        if (client < 0) {
            return;
        }
        // Read the request head and body: the client sends a small JSON body.
        std::string request;
        char buf[4096];
        while (request.find("\r\n\r\n") == std::string::npos) {
            const ssize_t n = ::recv(client, buf, sizeof(buf), 0);
            if (n <= 0) {
                ::close(client);
                return;
            }
            request.append(buf, static_cast<size_t>(n));
        }
        const std::string body =
            "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n"
            "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n";
        const std::string response = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: " +
                                     std::to_string(body.size()) + "\r\nConnection: close\r\n\r\n" + body;
        ::send(client, response.data(), response.size(), 0);
        ::close(client);
    }

    int m_fd = -1;
    int m_port = 0;
    std::thread m_thread;
};

}  // namespace

// ─── A callback may destroy the service ──────────────────────────────────────
//
// The completion and error callbacks of sendSseRequest are the last thing the
// service does for a request: a callback may destroy the service, for example
// by destroying the HttpAgent that owns it, and the service must not touch
// itself afterwards.

TEST(HttpServiceDeathTest, SseErrorCallbackMayDestroyTheService) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            auto service = std::make_unique<HttpService>();
            HttpService* raw = service.get();
            HttpRequest request;
            request.url = kUnsupportedUrl;
            request.method = HttpMethod::POST;
            request.cancelKey = "run-1";
            std::string outcome = "none";
            raw->sendSseRequest(
                request, [](const HttpResponse&) {},
                [&](const HttpResponse&) {
                    outcome = "completed";
                    service.reset();
                },
                [&](const AgentError& e) {
                    outcome = "failed code=" + std::to_string(static_cast<int>(e.code()));
                    service.reset();
                });
            exitWithOutcome("outcome=" + outcome + " destroyed=" + (service ? "no" : "yes"));
        },
        ::testing::ExitedWithCode(0),
        "outcome=failed code=" + std::to_string(static_cast<int>(ErrorCode::NetworkError)) + " destroyed=yes");
}

TEST(HttpServiceDeathTest, OnErrorMayDestroyTheAgent) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            auto agent = HttpAgent::builder().withUrl(kUnsupportedUrl).build();
            std::string outcome = "none";
            agent->runAgent(
                RunAgentParams(),
                [&](const RunAgentResult&) {
                    outcome = "succeeded";
                    agent.reset();
                },
                [&](const std::string&) {
                    outcome = "failed";
                    agent.reset();
                });
            exitWithOutcome("outcome=" + outcome + " destroyed=" + (agent ? "no" : "yes"));
        },
        ::testing::ExitedWithCode(0), "outcome=failed destroyed=yes");
}

TEST(HttpServiceDeathTest, OnSuccessMayDestroyTheAgent) {
    useThreadsafeDeathTests();
    EXPECT_EXIT(
        {
            OneRunServer server;
            auto agent = HttpAgent::builder().withUrl(server.url()).withTimeout(5).build();
            std::string outcome = "none";
            agent->runAgent(
                RunAgentParams(),
                [&](const RunAgentResult&) {
                    outcome = "succeeded";
                    agent.reset();
                },
                [&](const std::string& error) {
                    outcome = "failed: " + error;
                    agent.reset();
                });
            exitWithOutcome("outcome=" + outcome + " destroyed=" + (agent ? "no" : "yes"));
        },
        ::testing::ExitedWithCode(0), "outcome=succeeded destroyed=yes");
}

// ─── A header that cannot be allocated ───────────────────────────────────────
//
// When curl_slist_append cannot allocate a header, the request fails with a
// Network error, and the header list built so far is freed exactly once. A
// double free crashes the child process here, and an AddressSanitizer build
// reports it.

namespace {

// Sends a POST with headers X-First and X-Second, through sendSseRequest or,
// when @p sse is false, sendRequest, and describes how it ended.
std::string sendWithTwoHeaders(bool sse) {
    HttpService service;
    HttpRequest request;
    request.url = kUnsupportedUrl;  // never contacted: the request fails while it is built
    request.method = HttpMethod::POST;
    request.headers = {{"X-First", "1"}, {"X-Second", "2"}};
    request.body = "{}";
    std::string outcome = "none";
    const auto onError = [&](const AgentError& e) {
        outcome = "error code=" + std::to_string(static_cast<int>(e.code())) + " message=" + e.message();
    };
    if (sse) {
        service.sendSseRequest(
            request, [](const HttpResponse&) {}, [&](const HttpResponse&) { outcome = "completed"; }, onError);
    } else {
        service.sendRequest(request, [&](const HttpResponse&) { outcome = "response"; }, onError);
    }
    return "outcome=" + outcome;
}

}  // namespace

TEST(HttpServiceDeathTest, RequestFailsCleanlyWhenAHeaderCannotBeAllocated) {
    useThreadsafeDeathTests();
    struct Case {
        const char* name;
        bool sse;
        const char* failingHeader;  // the list holds the headers before it
    };
    const std::string expected =
        "outcome=error code=" + std::to_string(static_cast<int>(ErrorCode::NetworkError)) + " message=std::bad_alloc";
    for (const Case& c : {Case{"sendRequest, request header", false, "X-Second: 2"},
                          Case{"sendSseRequest, request header", true, "X-Second: 2"},
                          Case{"sendSseRequest, SSE header", true, "Accept: text/event-stream"}}) {
        SCOPED_TRACE(c.name);
        EXPECT_EXIT(
            {
                g_failingHeader = c.failingHeader;
                exitWithOutcome(sendWithTwoHeaders(c.sse));
            },
            ::testing::ExitedWithCode(0), expected);
    }
}
