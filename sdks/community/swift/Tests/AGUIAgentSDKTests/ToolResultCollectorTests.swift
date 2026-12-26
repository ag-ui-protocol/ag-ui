// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

@testable import AGUIAgentSDK
import AGUICore
import XCTest

final class ToolResultCollectorTests: XCTestCase {
    private func result(_ id: String) -> ToolMessage {
        ToolMessage(id: "m_\(id)", content: "", toolCallId: id)
    }

    func test_takeResults_returnsTheRunsResults_andReleasesIt() async throws {
        let collector = ToolResultCollector()
        await collector.begin(runId: "r1")
        try await collector.sendToolResponse(result("c1"), threadId: "t1", runId: "r1")

        let taken = await collector.takeResults(runId: "r1")

        XCTAssertEqual(taken.map(\.toolCallId), ["c1"])
        let isEmpty = await collector.isEmpty
        XCTAssertTrue(isEmpty)
    }

    func test_resultAfterTheRunIsTaken_isDropped() async throws {
        let collector = ToolResultCollector()
        await collector.begin(runId: "r1")
        _ = await collector.takeResults(runId: "r1")

        // A tool that finishes after its run ended
        try await collector.sendToolResponse(result("late"), threadId: "t1", runId: "r1")

        let isEmpty = await collector.isEmpty
        XCTAssertTrue(isEmpty)
    }

    func test_takingOneRun_leavesOtherRunsUntouched() async throws {
        let collector = ToolResultCollector()
        await collector.begin(runId: "r1")
        await collector.begin(runId: "r2")
        try await collector.sendToolResponse(result("c1"), threadId: "t1", runId: "r1")
        try await collector.sendToolResponse(result("c2"), threadId: "t2", runId: "r2")

        _ = await collector.takeResults(runId: "r1")

        let other = await collector.takeResults(runId: "r2")
        XCTAssertEqual(other.map(\.toolCallId), ["c2"])
    }
}
