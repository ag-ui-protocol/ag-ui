// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import Foundation
import XCTest
@testable import AGUIClient
import AGUICore

/// Following a redirect re-sends the run request (its custom credential
/// headers and, for 307 and 308, its body) to whatever host the Location
/// header names. These tests run real URLSession requests against an origin
/// on 127.0.0.1 that redirects to a target on another port, and check that
/// nothing reaches the target.
final class RedirectRefusalTests: XCTestCase {
    /// The redirect statuses URLSession follows by default.
    private let followedStatuses = [301, 302, 303, 307, 308]

    private var servers: RedirectServers!

    override func setUpWithError() throws {
        servers = try RedirectServers()
    }

    override func tearDown() {
        servers.stop()
        servers = nil
    }

    func testDefaultTransportRefusesEveryRedirect() async throws {
        let transport = HttpTransport(configuration: configuration())

        for status in followedStatuses {
            do {
                _ = try await transport.execute(endpoint: "/\(status)", input: input)
                XCTFail("HTTP \(status): the redirect was followed")
            } catch {
                XCTAssertEqual(error as? ClientError, .redirectRefused(statusCode: status, origin: servers.originName))
                XCTAssertEqual(error.localizedDescription, refusal(status))
            }
        }

        XCTAssertEqual(servers.target.requests.map(\.summary), [])
        // Each run request did reach the origin, with its credential and body.
        XCTAssertEqual(servers.origin.requests.map(\.requestLine), followedStatuses.map { "POST /agent/\($0)" })
        XCTAssertTrue(servers.origin.requests.allSatisfy { $0.headers["x-api-key"] == "example-key" && !$0.body.isEmpty })
    }

    func testRunStreamFailsAfterOneRequestWhenRetriesAreConfigured() async throws {
        let agent = HttpAgent(configuration: configuration(retryPolicy: .fixed(maxAttempts: 2, delay: 0)))

        do {
            for try await _ in agent.run(input: input) {}
            XCTFail("The redirect was followed")
        } catch {
            XCTAssertEqual(error.localizedDescription, refusal(307))
        }

        XCTAssertEqual(servers.origin.requests.count, 1)
        XCTAssertEqual(servers.target.requests.map(\.summary), [])
    }

    func testCreatedClientReturnsRedirectsUnfollowed() async throws {
        try await assertRedirectsReturnedUnfollowed(by: URLSessionHTTPClient.create(configuration: .ephemeral))
    }

    func testSuppliedSessionReturnsRedirectsUnfollowed() async throws {
        let session = URLSession(configuration: .ephemeral)
        try await assertRedirectsReturnedUnfollowed(by: URLSessionHTTPClient(session: session))
    }

    func testSuppliedSessionDelegateThatFollowsRedirectsIsOverridden() async throws {
        let session = URLSession(configuration: .ephemeral, delegate: RedirectFollowingDelegate(), delegateQueue: nil)
        try await assertRedirectsReturnedUnfollowed(by: URLSessionHTTPClient(session: session))
    }

    // MARK: - Helpers

    private var input: RunAgentInput { RunAgentInput(threadId: "thread", runId: "run") }

    private func configuration(
        retryPolicy: HttpAgentConfiguration.RetryPolicy = .none
    ) -> HttpAgentConfiguration {
        var configuration = HttpAgentConfiguration(
            baseURL: servers.originURL.appendingPathComponent("agent"),
            retryPolicy: retryPolicy
        )
        configuration.apiKey = "example-key"
        return configuration
    }

    private func refusal(_ status: Int) -> String {
        "Refused a \(status) redirect from \(servers.originName): "
            + "redirects are not followed; configure the final URL instead"
    }

    /// Sends a POST with a credential header and a body for each followed
    /// status, and expects the 3xx back with nothing sent to the target.
    private func assertRedirectsReturnedUnfollowed(
        by client: URLSessionHTTPClient,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async throws {
        for status in followedStatuses {
            var request = URLRequest(url: servers.originURL.appendingPathComponent("\(status)"))
            request.httpMethod = "POST"
            request.setValue("example-key", forHTTPHeaderField: "X-API-Key")
            request.httpBody = Data(#"{"threadId":"thread"}"#.utf8)

            let response = try await client.execute(request)

            XCTAssertEqual(response.statusCode, status, file: file, line: line)
        }
        XCTAssertEqual(servers.target.requests.map(\.summary), [], file: file, line: line)
    }
}

// MARK: - RedirectFollowingDelegate

/// A session delegate that follows every redirect, as a caller's own session
/// delegate might.
private final class RedirectFollowingDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(request)
    }
}

// MARK: - RedirectServers

/// An origin that answers each request with the 3xx status its path ends with
/// (307 when the path does not end with a number), with a Location at the
/// target. The target answers with a complete run and records every request.
private final class RedirectServers {
    let origin: LoopbackHTTPServer
    let target: LoopbackHTTPServer

    init() throws {
        let runEvents = """
        data: {"type":"RUN_STARTED","threadId":"thread","runId":"run"}

        data: {"type":"RUN_FINISHED","threadId":"thread","runId":"run"}


        """
        let target = try LoopbackHTTPServer { _ in
            LoopbackHTTPServer.response(status: 200, headers: ["Content-Type": "text/event-stream"], body: runEvents)
        }
        let location = "http://127.0.0.1:\(target.port)/collect"
        origin = try LoopbackHTTPServer { request in
            let status = request.path.split(separator: "/").last.flatMap { Int($0) } ?? 307
            return LoopbackHTTPServer.response(status: status, headers: ["Location": location])
        }
        self.target = target
    }

    /// The origin's base URL.
    var originURL: URL {
        URL(string: originName)!
    }

    /// The origin as a refused-redirect error names it.
    var originName: String {
        "http://127.0.0.1:\(origin.port)"
    }

    func stop() {
        origin.stop()
        target.stop()
    }
}

// MARK: - LoopbackHTTPServer

/// A minimal HTTP/1.1 server on 127.0.0.1. It reads one request per
/// connection, records it, answers with `respond`, and closes the connection.
private final class LoopbackHTTPServer: @unchecked Sendable {
    struct Request {
        let method: String
        let path: String
        /// Header names are lowercased.
        let headers: [String: String]
        let body: Data

        var requestLine: String {
            "\(method) \(path)"
        }

        /// The request line, its credential header and its body size, so a
        /// failure shows what reached the server.
        var summary: String {
            "\(requestLine) x-api-key=\(headers["x-api-key"] ?? "none") body=\(body.count) bytes"
        }
    }

    let port: UInt16
    private let listener: Int32
    private let source: DispatchSourceRead
    private let respond: @Sendable (Request) -> Data
    private let lock = NSLock()
    private var received: [Request] = []

    /// Every request the server has read, in order.
    var requests: [Request] {
        lock.lock()
        defer { lock.unlock() }
        return received
    }

    init(respond: @escaping @Sendable (Request) -> Data) throws {
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        guard listener >= 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = 0
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let listening = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { address in
                bind(listener, address, length) == 0
                    && listen(listener, 16) == 0
                    && getsockname(listener, address, &length) == 0
            }
        }
        guard listening, fcntl(listener, F_SETFL, O_NONBLOCK) == 0 else {
            let error = POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            close(listener)
            throw error
        }

        self.listener = listener
        port = UInt16(bigEndian: address.sin_port)
        self.respond = respond
        source = DispatchSource.makeReadSource(
            fileDescriptor: listener,
            queue: DispatchQueue(label: "LoopbackHTTPServer")
        )
        source.setEventHandler { [weak self] in
            self?.acceptConnections()
        }
        source.setCancelHandler {
            close(listener)
        }
        source.resume()
    }

    deinit {
        source.cancel()
    }

    func stop() {
        source.cancel()
    }

    /// A response with a body and `Connection: close`.
    static func response(status: Int, headers: [String: String] = [:], body: String = "") -> Data {
        var head = "HTTP/1.1 \(status) Status\r\n"
        for (name, value) in headers {
            head += "\(name): \(value)\r\n"
        }
        head += "Content-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
        return Data((head + body).utf8)
    }

    private func acceptConnections() {
        while true {
            let connection = accept(listener, nil, nil)
            guard connection >= 0 else {
                return
            }
            serve(connection)
        }
    }

    private func serve(_ connection: Int32) {
        defer { close(connection) }
        var noSignal: Int32 = 1
        setsockopt(connection, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(connection, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        _ = fcntl(connection, F_SETFL, fcntl(connection, F_GETFL) & ~O_NONBLOCK)

        guard let request = readRequest(from: connection) else {
            return
        }
        lock.lock()
        received.append(request)
        lock.unlock()

        let response = respond(request)
        response.withUnsafeBytes { buffer in
            guard let base = buffer.baseAddress else {
                return
            }
            var offset = 0
            while offset < buffer.count {
                let written = send(connection, base + offset, buffer.count - offset, 0)
                guard written > 0 else {
                    return
                }
                offset += written
            }
        }
    }

    private func readRequest(from connection: Int32) -> Request? {
        var data = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        func receiveMore() -> Bool {
            let count = recv(connection, &chunk, chunk.count, 0)
            guard count > 0 else {
                return false
            }
            data.append(contentsOf: chunk[0 ..< count])
            return true
        }

        let separator = Data("\r\n\r\n".utf8)
        var headEnd = data.range(of: separator)
        while headEnd == nil {
            guard receiveMore() else {
                return nil
            }
            headEnd = data.range(of: separator)
        }
        guard let headEnd else {
            return nil
        }

        var lines = String(decoding: data[..<headEnd.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let requestLine = lines.removeFirst().split(separator: " ")
        guard requestLine.count >= 2 else {
            return nil
        }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else {
                continue
            }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...]
                .trimmingCharacters(in: .whitespaces)
        }

        let bodyStart = headEnd.upperBound
        let bodyLength = Int(headers["content-length"] ?? "") ?? 0
        while data.count - bodyStart < bodyLength {
            guard receiveMore() else {
                break
            }
        }
        return Request(
            method: String(requestLine[0]),
            path: String(requestLine[1]),
            headers: headers,
            body: data.subdata(in: bodyStart ..< min(data.count, bodyStart + bodyLength))
        )
    }
}
