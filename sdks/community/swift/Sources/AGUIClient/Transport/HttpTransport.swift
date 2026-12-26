// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
import Foundation

/// Low-level HTTP transport for AG-UI agent communication.
///
/// `HttpTransport` handles HTTP communication with AG-UI agents using
/// dependency injection for testability and flexibility. It accepts any
/// `HTTPClient` implementation, defaulting to `URLSessionHTTPClient`.
///
/// ## Example
///
/// ```swift
/// // Default usage with URLSession
/// let config = HttpAgentConfiguration(baseURL: agentURL)
/// let transport = HttpTransport(configuration: config)
///
/// // With custom HTTP client (e.g., for testing)
/// let mockClient = MockHTTPClient()
/// let transport = HttpTransport(
///     configuration: config,
///     httpClient: mockClient
/// )
///
/// // Execute request
/// let bytes = try await transport.execute(endpoint: "/run", input: input)
/// ```
public actor HttpTransport {
    private let httpClient: any HTTPClient
    private let configuration: HttpAgentConfiguration

    /// Creates a new HTTP transport with dependency injection.
    ///
    /// - Parameters:
    ///   - configuration: HTTP agent configuration
    ///   - httpClient: HTTP client implementation (optional)
    ///
    /// If no HTTP client is provided, creates a default `URLSessionHTTPClient`
    /// configured according to the provided configuration.
    ///
    /// ## Default Client Configuration
    ///
    /// When using the default client, URLSession is configured with:
    /// - Request timeout from configuration
    /// - Resource timeout from configuration
    /// - Custom headers from configuration
    /// - User-Agent header set to "AGUISwift/1.0"
    /// - A delegate that refuses every redirect
    ///
    /// ## Dependency Injection
    ///
    /// For testing or custom networking, inject a custom HTTPClient:
    ///
    /// ```swift
    /// let mockClient = MockHTTPClient()
    /// let transport = HttpTransport(
    ///     configuration: config,
    ///     httpClient: mockClient
    /// )
    /// ```
    public init(
        configuration: HttpAgentConfiguration,
        httpClient: (any HTTPClient)? = nil
    ) {
        self.configuration = configuration

        if let httpClient {
            self.httpClient = httpClient
        } else {
            // Create default URLSession-based client
            let sessionConfig = URLSessionConfiguration.default
            // timeoutIntervalForRequest: max idle time between consecutive bytes (per-chunk).
            // For AI streaming, the inference step can take 30-120 s before the first
            // token arrives; use at least 5 minutes so we don't cut off mid-inference.
            // timeoutIntervalForResource: total wall-clock cap for the full stream.
            // Cap at 1 hour so even long agent runs complete without being killed.
            sessionConfig.timeoutIntervalForRequest = max(configuration.timeout, 300)
            sessionConfig.timeoutIntervalForResource = max(configuration.timeout, 3600)

            // Merge auth + explicit headers, then add User-Agent.
            // buildHeaders() unifies bearerToken, apiKey, and headers in one call
            // so auth is always applied even when set after init.
            var headers = configuration.buildHeaders()
            headers["User-Agent"] = "AGUISwift/1.0"
            sessionConfig.httpAdditionalHeaders = headers

            self.httpClient = URLSessionHTTPClient.create(configuration: sessionConfig)
        }
    }

    /// Executes an HTTP request and returns streaming bytes.
    ///
    /// - Parameters:
    ///   - endpoint: The endpoint path (e.g., "/run")
    ///   - input: The run agent input to send
    ///   - lastEventId: When provided, sets the `Last-Event-ID` header so the server
    ///     can resume the stream from the last processed event (SSE reconnection).
    ///     Pass `nil` (the default) for a fresh stream with no resume cursor.
    /// - Returns: An async sequence of bytes from the server
    /// - Throws: `ClientError` if the request fails
    ///
    /// ## Request Format
    ///
    /// The request is constructed as:
    /// - Method: POST
    /// - URL: `baseURL` + `endpoint`
    /// - Headers:
    ///   - Content-Type: application/json
    ///   - Accept: text/event-stream
    ///   - Headers from `configuration.buildHeaders()`, overriding the defaults above
    ///   - Last-Event-ID: `lastEventId` (when non-nil)
    /// - Body: JSON-encoded `RunAgentInput`
    ///
    /// ## Response Validation
    ///
    /// Validates the HTTP response:
    /// - Status code must be 200-299. A redirect is never followed: any 3xx
    ///   fails, because following it would re-send the request, with its
    ///   credential headers and, for 307 and 308, its body, to another URL.
    ///   Configure the final URL instead.
    /// - Content-Type must be `text/event-stream` (parameters are accepted)
    ///
    /// ## Error Handling
    ///
    /// Throws `ClientError` for:
    /// - Encoding failures → `.encodingError`
    /// - 3xx status codes → `.redirectRefused(statusCode:origin:)`, which names
    ///   the origin of the request URL only, never its path or query
    /// - Other non-2xx status codes → `.httpError(statusCode:)`
    /// - Missing or non-SSE Content-Type → `.invalidResponse`
    /// - Network errors → `.networkError`, `.timeout`, `.cancelled`
    public func execute(
        endpoint: String,
        input: RunAgentInput,
        lastEventId: String? = nil
    ) async throws -> AsyncThrowingStream<UInt8, Error> {
        // Construct URL
        let url = configuration.baseURL.appendingPathComponent(endpoint)

        // Create request
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")

        // Apply headers to the request itself so injected clients receive them too.
        // Explicit configuration overrides defaults regardless of header name casing.
        for (field, value) in configuration.buildHeaders() {
            request.setValue(value, forHTTPHeaderField: field)
        }

        // SSE reconnection resume cursor — only set when the caller has a prior event id
        if let lastEventId {
            request.setValue(lastEventId, forHTTPHeaderField: "Last-Event-ID")
        }

        // Encode RunAgentInput to JSON
        let encoder = JSONEncoder()
        do {
            request.httpBody = try encoder.encode(input)
        } catch {
            throw ClientError.encodingError(error)
        }

        // Execute request via injected HTTP client
        let response = try await httpClient.execute(request)

        // A redirect is refused whatever the HTTP client did with it.
        if (300 ... 399).contains(response.statusCode) {
            throw ClientError.redirectRefused(statusCode: response.statusCode, origin: Self.origin(of: url))
        }

        // Validate HTTP status code
        guard (200 ... 299).contains(response.statusCode) else {
            throw ClientError.httpError(statusCode: response.statusCode)
        }

        let mediaType = response.httpResponse.value(forHTTPHeaderField: "Content-Type")?
            .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard mediaType == "text/event-stream" else {
            throw ClientError.invalidResponse
        }

        return response.bytes
    }

    /// Names a URL by its origin (scheme, host and port) for an error message.
    /// The path, query, fragment and user info can carry credentials and are
    /// left out, as is a scheme's default port.
    private static func origin(of url: URL) -> String {
        let components = URLComponents(url: url, resolvingAgainstBaseURL: true)
        guard let scheme = components?.scheme?.lowercased(),
              let host = components?.host?.lowercased(),
              !host.isEmpty
        else {
            return "the request URL"
        }
        let defaultPort = ["http": 80, "https": 443][scheme]
        guard let port = components?.port, port != defaultPort else {
            return "\(scheme)://\(host)"
        }
        return "\(scheme)://\(host):\(port)"
    }
}
