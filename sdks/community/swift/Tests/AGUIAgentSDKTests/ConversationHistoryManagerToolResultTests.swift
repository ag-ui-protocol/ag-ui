// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

@testable import AGUIAgentSDK
import AGUICore
import XCTest

final class ConversationHistoryManagerToolResultTests: XCTestCase {
    private let call = ToolCall(id: "c1", function: FunctionCall(name: "barChart", arguments: "{}"))

    func test_insertToolResult_afterItsCall_isRecorded() async {
        let manager = ConversationHistoryManager()
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call]), to: "t1")
        await manager.append(message: UserMessage(id: "u2", content: "Next"), to: "t1")

        let recorded = await manager.insertToolResult(ToolMessage(id: "m1", content: "", toolCallId: "c1"), to: "t1")

        XCTAssertTrue(recorded)
        let roles = await manager.history(for: "t1").map(\.role)
        XCTAssertEqual(roles, [.assistant, .tool, .user])
    }

    func test_insertToolResult_withoutItsCall_isDropped() async {
        // Given: a thread cleared after the call was recorded
        let manager = ConversationHistoryManager()
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call]), to: "t1")
        await manager.clear(threadId: "t1")

        let recorded = await manager.insertToolResult(ToolMessage(id: "m1", content: "", toolCallId: "c1"), to: "t1")

        XCTAssertFalse(recorded)
        let history = await manager.history(for: "t1")
        XCTAssertTrue(history.isEmpty)
    }

    func test_insertToolResult_whenTheCallIsAlreadyAnswered_isDropped() async {
        // Given: a history (for example from a snapshot) that already answers the call
        let manager = ConversationHistoryManager()
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call]), to: "t1")
        await manager.append(message: ToolMessage(id: "m0", content: "server", toolCallId: "c1"), to: "t1")

        let recorded = await manager.insertToolResult(ToolMessage(id: "m1", content: "", toolCallId: "c1"), to: "t1")

        XCTAssertFalse(recorded)
        let contents = await manager.history(for: "t1").compactMap { ($0 as? ToolMessage)?.content }
        XCTAssertEqual(contents, ["server"])
    }
}
