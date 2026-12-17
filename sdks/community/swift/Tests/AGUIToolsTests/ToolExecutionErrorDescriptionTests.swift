// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
@testable import AGUITools
import Foundation
import XCTest

/// The descriptions reach the agent as failed tool results ("Error: <description>").
final class ToolExecutionErrorDescriptionTests: XCTestCase {
    private struct Underlying: LocalizedError {
        var errorDescription: String? {
            "disk full"
        }
    }

    func test_validationFailed_isTheMessage() {
        let error = ToolExecutionError.validationFailed(message: "Missing required field 'city'.")
        XCTAssertEqual(error.localizedDescription, "Missing required field 'city'.")
    }

    func test_otherCases_nameTheTool() {
        XCTAssertEqual(ToolExecutionError.toolNotFound(toolName: "weather").localizedDescription,
                       "Tool 'weather' is not registered.")
        XCTAssertEqual(ToolExecutionError.circuitBreakerOpen(toolName: "weather").localizedDescription,
                       "Tool 'weather' is temporarily unavailable.")
        XCTAssertEqual(ToolExecutionError.executionFailed(toolName: "weather", underlyingError: Underlying()).localizedDescription,
                       "Tool 'weather' failed: disk full")
        XCTAssertTrue(ToolExecutionError.timeout(toolName: "weather", duration: .seconds(2)).localizedDescription
            .hasPrefix("Tool 'weather' timed out after"))
    }

    func test_invalidArguments_reachTheAgentAsReadableError() async throws {
        // Given: an executor whose validation fails
        struct Rejecting: ToolExecutor {
            let tool = Tool(name: "weather", description: "", parameters: Data("{}".utf8))
            func validate(toolCall _: ToolCall) -> ToolValidationResult {
                .invalid(errors: ["Missing required field 'city'."])
            }

            func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
                .success(content: "")
            }
        }
        actor Capture: ToolResponseHandler {
            var contents: [String] = []
            func sendToolResponse(_ message: ToolMessage, threadId _: String?, runId _: String?) async throws {
                contents.append(message.content)
            }
        }
        let registry = DefaultToolRegistry()
        try await registry.register(executor: Rejecting())
        let capture = Capture()
        let manager = ToolExecutionManager(toolRegistry: registry, responseHandler: capture)
        let events: [any AGUIEvent] = [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "weather"),
            ToolCallArgsEvent(toolCallId: "c1", delta: "{}"),
            ToolCallEndEvent(toolCallId: "c1"),
        ]
        let input = AsyncStream<any AGUIEvent> { continuation in
            events.forEach { continuation.yield($0) }
            continuation.finish()
        }

        // When
        for try await _ in await manager.processEventStream(input, threadId: "t1", runId: "r1") {}

        // Then: the message says what's wrong, not "The operation couldn't be completed"
        let contents = await capture.contents
        XCTAssertEqual(contents, ["Error: Missing required field 'city'."])
    }
}
