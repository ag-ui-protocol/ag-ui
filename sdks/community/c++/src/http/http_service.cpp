#include "http/http_service.h"
#include <curl/curl.h>
#include <cctype>
#include "core/logger.h"

namespace agui {

static std::once_flag s_curlInitFlag;
static std::string s_curlInitError;

std::unique_ptr<IHttpService> HttpServiceFactory::createCurlService() {
    return std::make_unique<HttpService>();
}

// Macro to check curl_easy_setopt return values.
// A silent failure leaves libcurl in a default/wrong state (wrong URL, wrong method,
// missing headers, etc.) that is extremely hard to debug. Fail loudly instead.
#define CURL_CHECK_SETOPT(curl, opt, val)                                            \
    do {                                                                              \
        CURLcode _setopt_res = curl_easy_setopt((curl), (opt), (val));               \
        if (_setopt_res != CURLE_OK) {                                                \
            throw std::runtime_error(std::string("curl_easy_setopt(" #opt ") failed: ") + \
                                     curl_easy_strerror(_setopt_res));                \
        }                                                                             \
    } while (0)

namespace {

void unregisterCancelFlagFromMap(
    std::multimap<std::string, std::shared_ptr<std::atomic<bool>>>& cancelFlags,
    const std::string& key,
    const std::shared_ptr<std::atomic<bool>>& flag) {
    auto range = cancelFlags.equal_range(key);
    for (auto it = range.first; it != range.second; ) {
        if (it->second == flag) {
            it = cancelFlags.erase(it);
        } else {
            ++it;
        }
    }
}

// Append a header string to a curl_slist.
// curl_slist_append returns NULL on OOM and leaves the list as it was; storing
// that NULL would lose (and leak) the headers appended so far. Throw instead.
// The list is not freed here: its owner still holds it and frees it once
// (every caller appends to a CurlEasy's list, which ~CurlEasy frees).
struct curl_slist* appendCurlHeader(struct curl_slist* list, const char* header) {
    struct curl_slist* newList = curl_slist_append(list, header);
    if (!newList) {
        throw std::bad_alloc();
    }
    return newList;
}

// Owns one curl easy handle and its header list for a single request hop.
struct CurlEasy {
    CURL* curl = curl_easy_init();
    struct curl_slist* headers = nullptr;

    CurlEasy() = default;
    CurlEasy(const CurlEasy&) = delete;
    CurlEasy& operator=(const CurlEasy&) = delete;
    ~CurlEasy() {
        if (headers) {
            curl_slist_free_all(headers);
        }
        if (curl) {
            curl_easy_cleanup(curl);
        }
    }
};

// Redirect policy, matching the TypeScript client: no redirect is followed.
// libcurl's own redirect following is disabled because it re-sends custom
// headers (and, for 307/308, the body) to whatever URL a response names. Any
// 3xx response fails the request; endpoints behind a redirect must be
// configured with their final URL.
bool isRedirectStatus(long status) {
    return status >= 300 && status < 400;
}

// Status code of an HTTP status line ("HTTP/x.y NNN reason\r\n"): 0 when the
// header line is not a status line, -1 when it is one but the code is unreadable.
int parseStatusLine(const char* buffer, size_t length) {
    const std::string line(buffer, length);
    if (line.compare(0, 5, "HTTP/") != 0) {
        return 0;
    }
    const size_t spacePos = line.find(' ');
    if (spacePos == std::string::npos || spacePos + 4 > line.size()) {
        return -1;
    }
    int status = 0;
    for (size_t i = spacePos + 1; i < spacePos + 4; ++i) {
        if (!std::isdigit(static_cast<unsigned char>(line[i]))) {
            return -1;
        }
        status = status * 10 + (line[i] - '0');
    }
    return status;
}

// Header state of a non-streaming request.
struct ResponseHeaderContext {
    long redirectStatus = 0;  // the 3xx that stopped the transfer, 0 if none
};

// Header callback of a non-streaming request. A 3xx status line stops the
// transfer at once, before any header after it or any body byte is read.
size_t stopOnRedirectHeader(char* buffer, size_t size, size_t nitems, void* userdata) {
    const size_t realsize = size * nitems;
    auto* context = static_cast<ResponseHeaderContext*>(userdata);
    const int status = parseStatusLine(buffer, realsize);
    if (isRedirectStatus(status)) {
        context->redirectStatus = status;
        return 0;  // any value other than realsize makes libcurl abort the transfer
    }
    return realsize;
}

struct UrlOrigin {
    bool valid = false;
    std::string scheme;
    std::string host;
    std::string port;  // effective port, default filled in
};

std::string toLowerAscii(std::string value) {
    for (auto& c : value) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return value;
}

std::string defaultPortFor(const std::string& scheme) {
    if (scheme == "http") {
        return "80";
    }
    if (scheme == "https") {
        return "443";
    }
    return "";
}

UrlOrigin parseOrigin(const std::string& url) {
    UrlOrigin origin;
    CURLU* handle = curl_url();
    if (!handle) {
        return origin;
    }
    if (curl_url_set(handle, CURLUPART_URL, url.c_str(), 0) == CURLUE_OK) {
        char* scheme = nullptr;
        char* host = nullptr;
        char* port = nullptr;
        if (curl_url_get(handle, CURLUPART_SCHEME, &scheme, 0) == CURLUE_OK &&
            curl_url_get(handle, CURLUPART_HOST, &host, 0) == CURLUE_OK &&
            curl_url_get(handle, CURLUPART_PORT, &port, CURLU_DEFAULT_PORT) == CURLUE_OK) {
            origin.scheme = toLowerAscii(scheme);
            origin.host = toLowerAscii(host);
            origin.port = port;
            origin.valid = true;
        }
        curl_free(scheme);
        curl_free(host);
        curl_free(port);
    }
    curl_url_cleanup(handle);
    return origin;
}

// Port as an origin spells it: empty when it is the scheme's default.
std::string visiblePort(const UrlOrigin& origin) {
    return origin.port == defaultPortFor(origin.scheme) ? "" : origin.port;
}

std::string originString(const UrlOrigin& origin) {
    if (!origin.valid) {
        return "an unreadable URL";
    }
    std::string port = visiblePort(origin);
    return origin.scheme + "://" + origin.host + (port.empty() ? "" : ":" + port);
}

// The error for a refused redirect. It names the status and the origin of the
// request only, never its path or query string, which can carry credentials.
AgentError redirectRefused(const std::string& url, long status) {
    const UrlOrigin origin = parseOrigin(url);
    const std::string from = origin.valid ? originString(origin) : "the request URL";
    return AgentError(ErrorType::Network, ErrorCode::NetworkInvalidResponse,
                      "Refused a " + std::to_string(status) + " redirect from " + from +
                          ": redirects are not followed; configure the final URL instead");
}

// The error for a failed transfer. When a proxy refused the CONNECT tunnel,
// the message names the proxy's status, so it is not taken for the origin's.
std::string curlFailureMessage(CURL* curl, CURLcode res) {
    std::string message = std::string("CURL error: ") + curl_easy_strerror(res);
    long connectCode = 0;
    if (curl_easy_getinfo(curl, CURLINFO_HTTP_CONNECTCODE, &connectCode) == CURLE_OK && connectCode != 0 &&
        (connectCode < 200 || connectCode >= 300)) {
        message += " (proxy CONNECT returned status " + std::to_string(connectCode) + ")";
    }
    return message;
}

}  // namespace

HttpService::HttpService() {
    // curl_global_init must not be retried on failure; record the error once and throw on every
    // subsequent construction attempt instead.
    std::call_once(s_curlInitFlag, []() {
        CURLcode res = curl_global_init(CURL_GLOBAL_DEFAULT);
        if (res != CURLE_OK) {
            s_curlInitError = std::string("curl_global_init failed: ") + curl_easy_strerror(res);
        }
    });
    if (!s_curlInitError.empty()) {
        throw AgentError(ErrorType::Network, ErrorCode::NetworkConnectionFailed, s_curlInitError);
    }
}

HttpService::~HttpService() {
    // Note: Do not call curl_global_cleanup() here as there may be multiple instances
}

void HttpService::sendRequest(const HttpRequest& request, HttpResponseCallback responseCallbackFunc,
                                  HttpErrorCallback errorCallbackFunc) {
    // Blocking call: returns only after the full response is received.
    // The caller is responsible for running this on a worker thread if needed.
    HttpResponse response;

    try {
        // The handle is released at the end of this block, before any callback runs.
        CurlEasy easy;
        if (!easy.curl) {
            throw std::runtime_error("Failed to initialize CURL");
        }
        CURL* curl = easy.curl;

        // Set common options
        setupCurlOptions(curl, request, &easy.headers);

        std::string responseBody;
        CURLcode wfRes = curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, writeCallback);
        if (wfRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_setopt(WRITEFUNCTION) failed: ") +
                                     curl_easy_strerror(wfRes));
        }
        CURLcode wdRes = curl_easy_setopt(curl, CURLOPT_WRITEDATA, &responseBody);
        if (wdRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_setopt(WRITEDATA) failed: ") +
                                     curl_easy_strerror(wdRes));
        }
        ResponseHeaderContext headerContext;
        CURL_CHECK_SETOPT(curl, CURLOPT_HEADERFUNCTION, stopOnRedirectHeader);
        CURL_CHECK_SETOPT(curl, CURLOPT_HEADERDATA, &headerContext);

        // Execute request
        CURLcode res = curl_easy_perform(curl);

        // The header callback stopped the transfer on a 3xx status line. This
        // is checked first, so the intentional stop (a write error to libcurl)
        // is reported as the refused redirect, not as a transfer failure.
        if (headerContext.redirectStatus != 0) {
            throw redirectRefused(request.url, headerContext.redirectStatus);
        }

        if (res != CURLE_OK) {
            throw std::runtime_error(curlFailureMessage(curl, res));
        }

        long statusCode = 0;  // initialized to 0; check getinfo return to avoid UB on failure
        CURLcode infoRes = curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &statusCode);
        if (infoRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_getinfo(RESPONSE_CODE) failed: ") +
                                     curl_easy_strerror(infoRes));
        }

        if (isRedirectStatus(statusCode)) {
            throw redirectRefused(request.url, statusCode);
        }

        response.statusCode = static_cast<int>(statusCode);
        response.content = responseBody;

        // Get actual Content-Type from server response
        char* contentType = nullptr;
        CURLcode ctRes = curl_easy_getinfo(curl, CURLINFO_CONTENT_TYPE, &contentType);
        if (ctRes != CURLE_OK) {
            // Non-fatal: Content-Type is informational; log and continue.
            Logger::warningf("curl_easy_getinfo(CONTENT_TYPE) failed: ", curl_easy_strerror(ctRes));
        } else if (contentType) {
            response.headers["Content-Type"] = contentType;
        }

    } catch (const AgentError& e) {
        Logger::errorf("[HttpService] sendRequest failed: ", e.what());
        if (errorCallbackFunc) {
            errorCallbackFunc(e);
        }
        return;
    } catch (const std::exception& e) {
        Logger::errorf("[HttpService] sendRequest failed: ", e.what());
        if (errorCallbackFunc) {
            errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkError, e.what()));
        }
        return;
    }

    // Outside try-catch: business logic exceptions must not be wrapped as NetworkError.
    if (responseCallbackFunc) {
        responseCallbackFunc(response);
    }
}

// Registers the cancel flag of one SSE request under its URL and, if it has
// one, its own cancel key, so cancelRequest() and the libcurl write callback
// share one atomic flag. sendSseOnce calls release() once the transfer is
// over and before any completion or error callback: such a callback may
// destroy this service (with the HttpAgent that owns it), and nothing may
// touch the service after one. The destructor releases on the paths that throw.
class HttpService::CancelRegistration {
public:
    CancelRegistration(HttpService& service, const HttpRequest& request)
        : m_service(service), m_request(request), m_flag(std::make_shared<std::atomic<bool>>(false)) {
        std::lock_guard<std::mutex> lock(m_service.m_cancelMutex);
        m_service.registerCancelFlag(m_request.url, m_flag);
        if (hasOwnCancelKey()) {
            m_service.registerCancelFlag(m_request.cancelKey, m_flag);
        }
    }
    ~CancelRegistration() { release(); }
    CancelRegistration(const CancelRegistration&) = delete;
    CancelRegistration& operator=(const CancelRegistration&) = delete;

    // Valid until this registration is destroyed, also after release().
    std::atomic<bool>* flag() const { return m_flag.get(); }

    void release() {
        if (m_released) {
            return;
        }
        m_released = true;
        std::lock_guard<std::mutex> lock(m_service.m_cancelMutex);
        m_service.unregisterCancelFlag(m_request.url, m_flag);
        if (hasOwnCancelKey()) {
            m_service.unregisterCancelFlag(m_request.cancelKey, m_flag);
        }
    }

private:
    bool hasOwnCancelKey() const { return !m_request.cancelKey.empty() && m_request.cancelKey != m_request.url; }

    HttpService& m_service;
    const HttpRequest& m_request;
    std::shared_ptr<std::atomic<bool>> m_flag;
    bool m_released = false;
};

void HttpService::sendSseRequest(const HttpRequest& request, SseDataCallback sseDataCallbackFunc,
                                    SseCompleteCallback completeCallbackFunc, HttpErrorCallback errorCallbackFunc) {
    // Blocking call: streams SSE data synchronously until the connection closes.
    // The caller is responsible for running this on a worker thread if needed.
    CancelRegistration registration(*this, request);
    sendSseOnce(request, registration, sseDataCallbackFunc, completeCallbackFunc, errorCallbackFunc);

    // A callback may have destroyed this service: no member may be used here.
    Logger::debugf("[HttpService] sendSseRequest finished");
}

void HttpService::sendSseOnce(const HttpRequest& current, CancelRegistration& registration,
                              const SseDataCallback& sseDataCallbackFunc,
                              const SseCompleteCallback& completeCallbackFunc,
                              const HttpErrorCallback& errorCallbackFunc) {
    CurlEasy easy;
    CURL* curl = easy.curl;
    if (!curl) {
        Logger::errorf("[HttpService] Failed to initialize CURL");
        registration.release();
        if (errorCallbackFunc) {
            errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkError, "Failed to initialize CURL"));
        }
        return;
    }

    struct curl_slist*& headers = easy.headers;

    try {
        // Set common options (excluding total timeout)
        setupCurlOptions(curl, current, &headers);

        // SSE-specific configuration
        // 1. Remove total timeout limit for long-lived SSE connections
        CURL_CHECK_SETOPT(curl, CURLOPT_TIMEOUT_MS, 0L);

        // 2. Set connection timeout from request (falls back to 30s if not set)
        long connectTimeoutMs = current.timeoutMs > 0 ? static_cast<long>(current.timeoutMs) : 30000L;
        CURL_CHECK_SETOPT(curl, CURLOPT_CONNECTTIMEOUT_MS, connectTimeoutMs);

        // 3. Set low-speed timeout to detect network failures
        CURL_CHECK_SETOPT(curl, CURLOPT_LOW_SPEED_TIME, 60L);
        CURL_CHECK_SETOPT(curl, CURLOPT_LOW_SPEED_LIMIT, 1L);

        // 4. Enable TCP keep-alive to detect dead connections
        CURL_CHECK_SETOPT(curl, CURLOPT_TCP_KEEPALIVE, 1L);
        CURL_CHECK_SETOPT(curl, CURLOPT_TCP_KEEPIDLE, 120L);
        CURL_CHECK_SETOPT(curl, CURLOPT_TCP_KEEPINTVL, 60L);

        // 5. Add SSE-specific headers — use appendCurlHeader to detect OOM immediately.
        headers = appendCurlHeader(headers, "Accept: text/event-stream");
        headers = appendCurlHeader(headers, "Cache-Control: no-cache");
        headers = appendCurlHeader(headers, "Connection: keep-alive");
        CURL_CHECK_SETOPT(curl, CURLOPT_HTTPHEADER, headers);

        SseCallbackContext context(sseDataCallbackFunc, registration.flag());
        CURLcode sseWfRes = curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, sseWriteCallback);
        if (sseWfRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_setopt(WRITEFUNCTION) failed: ") +
                                     curl_easy_strerror(sseWfRes));
        }
        CURLcode sseWdRes = curl_easy_setopt(curl, CURLOPT_WRITEDATA, &context);
        if (sseWdRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_setopt(WRITEDATA) failed: ") +
                                     curl_easy_strerror(sseWdRes));
        }

        // Set header callback for HTTP status code extraction
        CURLcode hfRes = curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, sseHeaderCallback);
        if (hfRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_setopt(HEADERFUNCTION) failed: ") +
                                     curl_easy_strerror(hfRes));
        }
        CURLcode hdRes = curl_easy_setopt(curl, CURLOPT_HEADERDATA, &context);
        if (hdRes != CURLE_OK) {
            throw std::runtime_error(std::string("curl_easy_setopt(HEADERDATA) failed: ") +
                                     curl_easy_strerror(hdRes));
        }

        // Execute request
        CURLcode res = curl_easy_perform(curl);

        // The transfer is over, so there is nothing left to cancel. Every
        // branch below ends in a callback that may destroy this service.
        registration.release();

        // responseCode stays 0 on getinfo failure, triggering the error path below.
        long responseCode = 0;
        CURLcode rcRes = curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &responseCode);
        if (rcRes != CURLE_OK) {
            Logger::errorf("[HttpService] curl_easy_getinfo(RESPONSE_CODE) failed: ",
                           curl_easy_strerror(rcRes));
        }

        // sseHeaderCallback stops the transfer at a 3xx status line, before any
        // body is read. That intentional stop is checked before the generic
        // curl error handling below, which would report it as a write error.
        if (context.abortedForRedirect ||
            (res == CURLE_OK && isRedirectStatus(responseCode))) {
            const long status = context.abortedForRedirect ? context.httpStatusCode : responseCode;
            const AgentError refused = redirectRefused(current.url, status);
            Logger::errorf("[HttpService] ", refused.message());
            if (errorCallbackFunc) {
                errorCallbackFunc(refused);
            }
            return;
        }

        if (res == CURLE_OK) {
            if (responseCode >= 200 && responseCode < 300) {
                if (completeCallbackFunc) {
                    HttpResponse httpResponse;
                    httpResponse.statusCode = static_cast<int>(responseCode);
                    // content is empty: SSE data was already delivered incrementally via onData.
                    Logger::debugf("[HttpService] Calling onComplete callback, status: ", responseCode);
                    completeCallbackFunc(httpResponse);
                }
            } else {
                std::string errorMsg = "HTTP error: server returned status " + std::to_string(responseCode);
                if (!context.errorBody.empty()) {
                    errorMsg += ": " + context.errorBody;
                }
                Logger::errorf("[HttpService] ", errorMsg);
                if (errorCallbackFunc) {
                    errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkInvalidResponse, errorMsg));
                }
            }
        } else if (res == CURLE_WRITE_ERROR) {
            // Write callback returned 0 — distinguish between callback error, HTTP error, and user cancel
            if (context.abortedDueToCallbackException) {
                std::string errorMsg = "SSE data callback failed";
                if (!context.callbackExceptionMessage.empty()) {
                    errorMsg += ": " + context.callbackExceptionMessage;
                }
                Logger::errorf("[HttpService] ", errorMsg);
                if (errorCallbackFunc) {
                    errorCallbackFunc(
                        AgentError(ErrorType::Execution, ErrorCode::ExecutionAgentFailed, errorMsg));
                }
            } else if (context.abortedDueToHttpError) {
                // Aborted because sseWriteCallback detected non-2xx status
                std::string errorMsg = "HTTP error: server returned status " + std::to_string(responseCode);
                if (!context.errorBody.empty()) {
                    errorMsg += ": " + context.errorBody;
                }
                Logger::errorf("[HttpService] ", errorMsg);
                if (errorCallbackFunc) {
                    errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkInvalidResponse, errorMsg));
                }
            } else if (context.cancelFlag && context.cancelFlag->load()) {
                // User cancelled the request — notify upper layer so it can clean up subscribers
                Logger::debugf("[HttpService] SSE request was cancelled by user");
                if (completeCallbackFunc) {
                    HttpResponse cancelledResponse;
                    cancelledResponse.cancelled = true;
                    completeCallbackFunc(cancelledResponse);
                }
            } else {
                // Unknown write error
                std::string errorMsg = "CURL write error: ";
                errorMsg += curl_easy_strerror(res);
                Logger::errorf("[HttpService] ", errorMsg);
                if (errorCallbackFunc) {
                    errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkError, errorMsg));
                }
            }
        } else {
            // Other CURL errors (connection failure, proxy CONNECT failure, timeout, SSL error, etc.)
            const std::string errorMsg = curlFailureMessage(curl, res);
            Logger::errorf("[HttpService] ", errorMsg);
            if (errorCallbackFunc) {
                errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkError, errorMsg));
            }
        }

    } catch (const std::exception& e) {
        Logger::errorf("[HttpService] Exception caught: ", e.what());
        registration.release();
        if (errorCallbackFunc) {
            errorCallbackFunc(AgentError(ErrorType::Network, ErrorCode::NetworkError, e.what()));
        }
    }
}

void HttpService::registerCancelFlag(const std::string& key, const std::shared_ptr<std::atomic<bool>>& flag) {
    m_cancelFlags.emplace(key, flag);
}

void HttpService::unregisterCancelFlag(const std::string& key, const std::shared_ptr<std::atomic<bool>>& flag) {
    unregisterCancelFlagFromMap(m_cancelFlags, key, flag);
}

void HttpService::cancelRequest(const std::string& requestKey) {
    std::lock_guard<std::mutex> lock(m_cancelMutex);
    auto range = m_cancelFlags.equal_range(requestKey);
    for (auto it = range.first; it != range.second; ++it) {
        it->second->store(true);
    }
}

void HttpService::setupCurlOptions(CURL* curl, const HttpRequest& request, struct curl_slist** headers) {
    CURL_CHECK_SETOPT(curl, CURLOPT_URL, request.url.c_str());

    // Set HTTP method
    switch (request.method) {
        case HttpMethod::GET:
            CURL_CHECK_SETOPT(curl, CURLOPT_HTTPGET, 1L);
            break;
        case HttpMethod::POST:
            CURL_CHECK_SETOPT(curl, CURLOPT_POST, 1L);
            CURL_CHECK_SETOPT(curl, CURLOPT_POSTFIELDS, request.body.c_str());
            CURL_CHECK_SETOPT(curl, CURLOPT_POSTFIELDSIZE, static_cast<long>(request.body.length()));
            break;
        case HttpMethod::PUT:
            CURL_CHECK_SETOPT(curl, CURLOPT_CUSTOMREQUEST, "PUT");
            CURL_CHECK_SETOPT(curl, CURLOPT_POSTFIELDS, request.body.c_str());
            break;
        case HttpMethod::DELETE:
            CURL_CHECK_SETOPT(curl, CURLOPT_CUSTOMREQUEST, "DELETE");
            break;
        case HttpMethod::PATCH:
            CURL_CHECK_SETOPT(curl, CURLOPT_CUSTOMREQUEST, "PATCH");
            CURL_CHECK_SETOPT(curl, CURLOPT_POSTFIELDS, request.body.c_str());
            break;
    }

    for (const auto& [key, value] : request.headers) {
        std::string header = key + ": " + value;
        *headers = appendCurlHeader(*headers, header.c_str());
    }

    if (request.headers.find("Content-Type") == request.headers.end() && !request.body.empty()) {
        *headers = appendCurlHeader(*headers, "Content-Type: application/json");
    }

    CURL_CHECK_SETOPT(curl, CURLOPT_HTTPHEADER, *headers);

    if (request.timeoutMs > 0) {
        CURL_CHECK_SETOPT(curl, CURLOPT_TIMEOUT_MS, static_cast<long>(request.timeoutMs));
    }

    CURL_CHECK_SETOPT(curl, CURLOPT_SSL_VERIFYPEER, 1L);
    CURL_CHECK_SETOPT(curl, CURLOPT_SSL_VERIFYHOST, 2L);
    CURL_CHECK_SETOPT(curl, CURLOPT_USERAGENT, "AG-UI-CPP-SDK/1.0");
    // No redirect is followed: a 3xx fails the request (see isRedirectStatus).
    CURL_CHECK_SETOPT(curl, CURLOPT_FOLLOWLOCATION, 0L);
    // Keep a proxy's CONNECT response away from the header callbacks: they read
    // status lines as the origin's. A failed CONNECT fails the transfer, and
    // curlFailureMessage names the proxy's status.
    CURL_CHECK_SETOPT(curl, CURLOPT_SUPPRESS_CONNECT_HEADERS, 1L);
}

// Static Callback Functions

size_t HttpService::writeCallback(void* contents, size_t size, size_t nmemb, void* userp) {
    size_t realsize = size * nmemb;
    std::string* str = static_cast<std::string*>(userp);
    str->append(static_cast<char*>(contents), realsize);
    return realsize;
}

size_t HttpService::sseWriteCallback(void* contents, size_t size, size_t nmemb, void* userp) {
    size_t realsize = size * nmemb;
    auto* context = static_cast<SseCallbackContext*>(userp);

    if (context->cancelFlag && context->cancelFlag->load()) {
        return 0;  // Returning 0 causes CURL to abort
    }

    // Collect error body and abort for non-2xx (or -1: malformed header line)
    // to prevent feeding the error response to the SSE parser.
    int statusCode = context->httpStatusCode;
    if (statusCode != 0 && (statusCode < 200 || statusCode >= 300)) {
        // Collect up to 8 KiB of server error body for diagnostics
        static constexpr size_t kMaxErrorBodySize = 8192;
        if (context->errorBody.size() < kMaxErrorBodySize) {
            size_t remaining = kMaxErrorBodySize - context->errorBody.size();
            context->errorBody.append(static_cast<char*>(contents),
                                      realsize < remaining ? realsize : remaining);
        }
        context->abortedDueToHttpError = true;
        Logger::errorf("[HttpService] SSE received non-2xx status: ", statusCode, ", aborting stream");
        return 0;  // Abort transfer for non-2xx responses
    }

    if (context->onData) {
        std::string chunk(static_cast<char*>(contents), realsize);
        HttpResponse httpResponse;
        httpResponse.statusCode = statusCode > 0 ? statusCode : 0;
        httpResponse.content = chunk;
        try {
            context->onData(httpResponse);
        } catch (const AgentError& error) {
            context->abortedDueToCallbackException = true;
            context->callbackExceptionMessage = error.message();
            Logger::errorf("[HttpService] SSE data callback threw AgentError: ", error.message());
            return 0;
        } catch (const std::exception& error) {
            context->abortedDueToCallbackException = true;
            context->callbackExceptionMessage = error.what();
            Logger::errorf("[HttpService] SSE data callback threw std::exception: ", error.what());
            return 0;
        } catch (...) {
            context->abortedDueToCallbackException = true;
            context->callbackExceptionMessage = "unknown exception";
            Logger::errorf("[HttpService] SSE data callback threw an unknown exception");
            return 0;
        }
    }

    return realsize;
}

size_t HttpService::sseHeaderCallback(char* buffer, size_t size, size_t nitems, void* userdata) {
    size_t realsize = size * nitems;
    auto* context = static_cast<SseCallbackContext*>(userdata);

    // Parse HTTP status line: "HTTP/x.x NNN reason\r\n"
    // Each new "HTTP/" status line (e.g. after a 1xx interim response) overwrites the
    // previous one, so the final value is correct.
    const int status = parseStatusLine(buffer, realsize);
    if (status == -1) {
        Logger::errorf("[HttpService] Failed to parse HTTP status code from header: ",
                       std::string(buffer, realsize));
        // -1 triggers the error path in sseWriteCallback
        context->httpStatusCode = -1;
    } else if (status != 0) {
        context->httpStatusCode = status;
        Logger::debugf("[HttpService] SSE HTTP status code: ", context->httpStatusCode);
        if (isRedirectStatus(status)) {
            // Stop at the status line: no further header and no body is read.
            context->abortedForRedirect = true;
            return 0;
        }
    }

    return realsize;
}

}  // namespace agui
