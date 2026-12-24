// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import Foundation

/// URLSession-based HTTP client implementation.
///
/// `URLSessionHTTPClient` is the default HTTP client that uses Apple's
/// URLSession for networking. It supports full URLSession configuration
/// and can be injected with a custom session for testing.
///
/// ## Example
///
/// ```swift
/// // Default usage
/// let client = URLSessionHTTPClient.create()
///
/// // Custom configuration
/// let config = URLSessionConfiguration.default
/// config.timeoutIntervalForRequest = 30
/// let session = URLSession(configuration: config)
/// let client = URLSessionHTTPClient(session: session)
///
/// // Execute request
/// let request = URLRequest(url: url)
/// let response = try await client.execute(request)
/// ```
///
/// ## Redirects
///
/// No redirect is followed. Following one would re-send the request, with its
/// credential headers and, for 307 and 308, its body, to the host the
/// `Location` header names. `execute(_:)` returns a 3xx response as it is, and
/// `HttpTransport` fails the run with `ClientError.redirectRefused`. Configure
/// the final URL instead.
public actor URLSessionHTTPClient: HTTPClient {
    private let session: URLSession

    /// Refuses every redirect. Stateless, so one instance serves every task.
    private static let redirectRefusal = RedirectRefusingDelegate()

    /// Creates a new URLSession HTTP client with the specified session.
    ///
    /// This is the primary initializer that accepts a URLSession instance,
    /// enabling full control over session configuration and injection of
    /// mock sessions for testing.
    ///
    /// Each request still refuses every redirect, through a task delegate
    /// that takes precedence over the session's own delegate.
    ///
    /// - Parameter session: The URLSession to use for requests
    ///
    /// ## Example
    ///
    /// ```swift
    /// let config = URLSessionConfiguration.default
    /// config.timeoutIntervalForRequest = 60
    /// let session = URLSession(configuration: config)
    /// let client = URLSessionHTTPClient(session: session)
    /// ```
    public init(session: URLSession) {
        self.session = session
    }

    deinit {
        // Release OS-level socket pool and free the session delegate.
        // invalidateAndCancel() is synchronous and safe to call from deinit.
        session.invalidateAndCancel()
    }

    /// Creates a new URLSession HTTP client with the specified configuration.
    ///
    /// This factory method provides a convenient way to create a client
    /// with custom URLSession configuration.
    ///
    /// - Parameter configuration: URLSession configuration (default: .default)
    /// - Returns: A new URLSession HTTP client
    ///
    /// ## Example
    ///
    /// ```swift
    /// let config = URLSessionConfiguration.ephemeral
    /// config.timeoutIntervalForRequest = 30
    /// let client = URLSessionHTTPClient.create(configuration: config)
    /// ```
    public static func create(
        configuration: URLSessionConfiguration = .default
    ) -> URLSessionHTTPClient {
        let session = URLSession(configuration: configuration, delegate: redirectRefusal, delegateQueue: nil)
        return URLSessionHTTPClient(session: session)
    }

    /// Executes an HTTP request using URLSession.
    ///
    /// - Parameter request: The URL request to execute
    /// - Returns: An HTTP response containing streaming bytes and metadata.
    ///   A redirect is not followed: its 3xx response is returned as it is.
    /// - Throws: `ClientError` if the request fails
    ///
    /// ## Error Mapping
    ///
    /// URLErrors, including those raised while streaming, are mapped to ClientError:
    /// - `.timedOut` → `.timeout`
    /// - `.cancelled` → `.cancelled`
    /// - Other errors → `.networkError`
    public func execute(_ request: URLRequest) async throws -> HTTPResponse {
        let (bytes, response): (URLSession.AsyncBytes, URLResponse)

        do {
            // The task delegate refuses redirects even on a supplied session.
            (bytes, response) = try await session.bytes(for: request, delegate: Self.redirectRefusal)
        } catch let error as URLError {
            throw Self.mapURLError(error)
        } catch {
            throw ClientError.networkError(error)
        }

        guard let httpResponse = response as? HTTPURLResponse else {
            throw ClientError.invalidResponse
        }

        // Bridge URLSession.AsyncBytes → AsyncThrowingStream<UInt8, Error> so that
        // HTTPResponse is decoupled from URLSession and can be mocked in tests.
        let stream = AsyncThrowingStream<UInt8, Error> { continuation in
            let task = Task {
                do {
                    for try await byte in bytes {
                        continuation.yield(byte)
                    }
                    continuation.finish()
                } catch let error as URLError {
                    // Map mid-stream failures so callers (and retry) see ClientError.
                    continuation.finish(throwing: Self.mapURLError(error))
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }

        return HTTPResponse(bytes: stream, httpResponse: httpResponse)
    }

    /// Maps URLError to ClientError.
    private static func mapURLError(_ error: URLError) -> ClientError {
        switch error.code {
        case .timedOut:
            return .timeout
        case .cancelled:
            return .cancelled
        default:
            return .networkError(error)
        }
    }
}

/// A URLSession delegate that refuses every redirect, so the task completes
/// with the 3xx response instead of sending the request to its `Location`.
private final class RedirectRefusingDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
