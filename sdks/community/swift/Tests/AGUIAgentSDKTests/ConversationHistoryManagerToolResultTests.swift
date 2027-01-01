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

    func test_insertToolResult_whenTheAnswerComesAfterText_isDropped() async {
        let manager = ConversationHistoryManager()
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call]), to: "t1")
        await manager.append(message: AssistantMessage(id: "a2", content: "Working."), to: "t1")
        await manager.append(message: ToolMessage(id: "m0", content: "server", toolCallId: "c1"), to: "t1")

        let recorded = await manager.insertToolResult(ToolMessage(id: "m1", content: "", toolCallId: "c1"), to: "t1")

        XCTAssertFalse(recorded)
        let results = await manager.history(for: "t1").compactMap { ($0 as? ToolMessage)?.id }
        XCTAssertEqual(results, ["m0"])
    }

    func test_beginTurn_answersOpenCalls_andALaterServerResultReplacesTheAnswer() async throws {
        let manager = ConversationHistoryManager()
        let other = ToolCall(id: "c2", function: FunctionCall(name: "lookup", arguments: "{}"))
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call, other]), to: "t1")
        await manager.append(message: ToolMessage(id: "m1", content: "ok", toolCallId: "c1"), to: "t1")

        let turn = await manager.beginTurn(
            UserMessage(id: "u2", content: "Next"), systemMessage: nil, in: "t1", maxLength: 0
        )

        XCTAssertEqual(turn.messages.map(\.role), [.assistant, .tool, .tool, .user])
        let answer = try XCTUnwrap(turn.messages[2] as? ToolMessage)
        XCTAssertEqual(answer.toolCallId, "c2")
        XCTAssertNotNil(answer.error)

        await manager.insertToolResult(ToolMessage(id: "m2", content: "found", toolCallId: "c2"), to: "t1")

        let history = await manager.history(for: "t1")
        XCTAssertEqual(history.map(\.id), ["a1", "m1", "m2", "u2"])
    }

    func test_beginTurn_answersEachUseOfAReusedCallId() async {
        let manager = ConversationHistoryManager()
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call]), to: "t1")
        await manager.append(message: AssistantMessage(id: "a2", toolCalls: [call]), to: "t1")
        await manager.append(message: ToolMessage(id: "m2", content: "ok", toolCallId: "c1"), to: "t1")

        let turn = await manager.beginTurn(
            UserMessage(id: "u2", content: "Next"), systemMessage: nil, in: "t1", maxLength: 0
        )

        XCTAssertEqual(turn.messages.map(\.role), [.assistant, .tool, .assistant, .tool, .user])
        XCTAssertEqual(turn.messages[3].id, "m2")
    }

    // MARK: - Trimming

    func test_trim_neverSplitsACallFromItsResults_andKeepsTheSystemPrompt() async {
        // Given: system, user, call, its result, user
        let manager = ConversationHistoryManager()
        await manager.append(message: SystemMessage(id: "sys", content: "Be brief"), to: "t1")
        await manager.append(message: UserMessage(id: "u1", content: "Chart"), to: "t1")
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call]), to: "t1")
        await manager.append(message: ToolMessage(id: "m1", content: "", toolCallId: "c1"), to: "t1")
        await manager.append(message: UserMessage(id: "u2", content: "Next"), to: "t1")

        // When: the limit would cut between the call and its result
        await manager.trim(threadId: "t1", maxLength: 2)

        // Then: the exchange is dropped whole, not split
        let ids = await manager.history(for: "t1").map(\.id)
        XCTAssertEqual(ids, ["sys", "u2"])
    }

    func test_trim_keepsTheLatestExchangeWhole_whenItExceedsTheLimit() async {
        // Given: a call with two results, the latest exchange
        let second = ToolCall(id: "c2", function: FunctionCall(name: "barChart", arguments: "{}"))
        let manager = ConversationHistoryManager()
        await manager.append(message: UserMessage(id: "u1", content: "Charts"), to: "t1")
        await manager.append(message: AssistantMessage(id: "a1", toolCalls: [call, second]), to: "t1")
        await manager.append(message: ToolMessage(id: "m1", content: "", toolCallId: "c1"), to: "t1")
        await manager.append(message: ToolMessage(id: "m2", content: "", toolCallId: "c2"), to: "t1")

        // When
        await manager.trim(threadId: "t1", maxLength: 2)

        // Then: the call and both results stay together
        let ids = await manager.history(for: "t1").map(\.id)
        XCTAssertEqual(ids, ["a1", "m1", "m2"])
    }
}
