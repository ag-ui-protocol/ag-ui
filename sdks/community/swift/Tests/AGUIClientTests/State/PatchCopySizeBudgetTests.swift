// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
@testable import AGUIClient
import XCTest

/// Tests for the copy size budget of JSON Patch application.
///
/// The copy value cap counts a value as 1 whatever its size. Copies of a
/// value that holds a large string therefore stay far inside the value cap
/// while the encoded document doubles with every copy. The copies of one run
/// may also write at most 16 MiB, measured as the estimated serialized size
/// of each copied value.
final class PatchCopySizeBudgetTests: XCTestCase {
    /// `{"x":{"s":"<4096 bytes>"}}`: about 4 KB of state.
    private static let exploitState = Data(#"{"x":{"s":""#.utf8)
        + Data(String(repeating: "a", count: 4_096).utf8)
        + Data(#""}}"#.utf8)

    // MARK: - The exploit

    func testSelfCopiesOfALargeStringStopAtTheSizeBudget() throws {
        // 13 copies of /x into itself: /x then holds 2^13 references to the
        // string, about 33 MB encoded, from a patch of about 530 bytes. They
        // write only 2^14 - 1 values, far inside the value cap.
        let patch = CopyPatches.selfCopies(of: "/x", keys: 0 ..< 13)
        var budget = PatchApplicator.CopyBudget()

        let result: Data
        do {
            result = try PatchApplicator().apply(patch: patch, to: Self.exploitState, copyBudget: &budget)
        } catch {
            XCTAssertTrue(isCopySizeBudgetFailure(error), "Expected the copy size budget failure, got: \(error)")
            return
        }
        XCTFail(
            "A \(patch.count)-byte patch on a \(Self.exploitState.count)-byte state was applied: "
                + "the state grew to \(result.count) bytes encoded"
        )
    }

    func testSizeBudgetFailureUsesUpTheBudgetOfTheRun() throws {
        var budget = PatchApplicator.CopyBudget()

        XCTAssertThrowsError(try PatchApplicator().apply(
            patch: CopyPatches.selfCopies(of: "/x", keys: 0 ..< 13),
            to: Self.exploitState,
            copyBudget: &budget
        )) { error in
            assertCopySizeBudgetExceeded(error)
        }

        XCTAssertEqual(budget.remaining, 0)
        XCTAssertEqual(budget.remainingBytes, 0)
        XCTAssertThrowsError(try PatchApplicator().apply(
            patch: Data(#"[{"op":"copy","from":"/n","path":"/m"}]"#.utf8),
            to: Data(#"{"n":0}"#.utf8),
            copyBudget: &budget
        ))
    }

    // MARK: - The estimate

    func testCopyCostFollowsTheSerializedSizeEstimate() throws {
        // object 2 + key "k" (1 + 3) + array (2 + 4 elements
        // + number 8 + "ab" 4 + true 4 + null 4) = 32.
        let value = try JSONSerialization.jsonObject(with: Data(#"{"k":[1,"ab",true,null]}"#.utf8))

        XCTAssertEqual(PatchApplicator.CopyBudget.copyCost(of: value, stoppingAfter: 1_000), 32)
        // Keys and strings are charged their UTF-8 length: "é" is 2 bytes.
        XCTAssertEqual(PatchApplicator.CopyBudget.copyCost(of: ["é": "é"], stoppingAfter: 1_000), 2 + 2 + 3 + 2 + 2)
        XCTAssertEqual(PatchApplicator.CopyBudget.copyCost(of: false, stoppingAfter: 1_000), 4)
        XCTAssertEqual(PatchApplicator.CopyBudget.copyCost(of: 2.5, stoppingAfter: 1_000), 8)
    }

    func testCopyCostStopsOncePastTheLimit() {
        // 60 levels that each hold the level below twice: a full walk would
        // never end.
        var value: Any = ["s": String(repeating: "a", count: 100)]
        for _ in 0 ..< 60 {
            value = ["l": value, "r": value]
        }

        let cost = PatchApplicator.CopyBudget.copyCost(of: value, stoppingAfter: 10_000)

        XCTAssertGreaterThan(cost, 10_000)
        XCTAssertLessThan(cost, 10_200)
    }

    func testSizeBudgetErrorNamesOnlyTheLimit() {
        XCTAssertEqual(
            PatchApplicator.PatchError.copySizeBudgetExceeded.errorDescription,
            "JSON Patch copy size budget exceeded"
        )
    }

    // MARK: - The boundary

    func testACopyThatFillsTheSizeBudgetExactlyIsApplied() throws {
        // A string of maxCopyBytes - 2 bytes costs exactly the budget.
        let state = Self.state(withStringOf: PatchApplicator.CopyBudget.maxCopyBytes - 2)
        var budget = PatchApplicator.CopyBudget()

        let result = try PatchApplicator().apply(
            patch: Data(#"[{"op":"copy","from":"/s","path":"/t"}]"#.utf8),
            to: state,
            copyBudget: &budget
        )

        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: result) as? [String: Any])
        XCTAssertEqual((json["t"] as? String)?.utf8.count, PatchApplicator.CopyBudget.maxCopyBytes - 2)
        XCTAssertEqual(budget.remainingBytes, 0)
        XCTAssertEqual(budget.remaining, PatchApplicator.CopyBudget.limit - 1)
    }

    func testACopyJustUnderTheSizeBudgetIsApplied() throws {
        let state = Self.state(withStringOf: PatchApplicator.CopyBudget.maxCopyBytes - 3)
        var budget = PatchApplicator.CopyBudget()

        _ = try PatchApplicator().apply(
            patch: Data(#"[{"op":"copy","from":"/s","path":"/t"}]"#.utf8),
            to: state,
            copyBudget: &budget
        )

        XCTAssertEqual(budget.remainingBytes, 1)
    }

    func testACopyOneByteOverTheSizeBudgetIsRejected() throws {
        let state = Self.state(withStringOf: PatchApplicator.CopyBudget.maxCopyBytes - 1)
        var budget = PatchApplicator.CopyBudget()

        XCTAssertThrowsError(try PatchApplicator().apply(
            patch: Data(#"[{"op":"copy","from":"/s","path":"/t"}]"#.utf8),
            to: state,
            copyBudget: &budget
        )) { error in
            assertCopySizeBudgetExceeded(error)
        }
    }

    // MARK: - A run (applyEvents)

    /// A delta that copies the 10 MiB string `/s` to `/<target>`. Two of them
    /// do not fit in one size budget.
    private static let tenMiB = 10 * 1_024 * 1_024

    private static func copyOfS(to target: String) -> StateDeltaEvent {
        StateDeltaEvent(delta: Data(#"[{"op":"copy","from":"/s","path":"/\#(target)"}]"#.utf8))
    }

    func testSizeBudgetPersistsAcrossTheDeltasOfARun() async throws {
        // RUN_STARTED comes from the server, so it does not reset the budget.
        let input = RunAgentInput(threadId: "t1", runId: "r1", state: Self.state(withStringOf: Self.tenMiB))
        let events: [any AGUIEvent] = [
            RunStartedEvent(threadId: "t1", runId: "r1"),
            Self.copyOfS(to: "t1"),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
            RunStartedEvent(threadId: "t1", runId: "r2"),
            Self.copyOfS(to: "t2"),
            RunFinishedEvent(threadId: "t1", runId: "r2"),
        ]

        let outcome = await collectRun(events.asyncStream.applyEvents(input: input))

        let error = try XCTUnwrap(outcome.error, "The second copy was applied in the budget of the first")
        assertCopySizeBudgetExceeded(error)
        let state = try XCTUnwrap(outcome.lastState)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: state) as? [String: Any])
        XCTAssertNotNil(json["t1"])
        XCTAssertNil(json["t2"], "A failed delta must leave the state unchanged")
    }

    func testEachClientStartedRunStartsANewSizeBudget() async throws {
        let first = await collectRun([
            RunStartedEvent(threadId: "t1", runId: "r1"),
            Self.copyOfS(to: "t1"),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
        ].asyncStream.applyEvents(
            input: RunAgentInput(threadId: "t1", runId: "r1", state: Self.state(withStringOf: Self.tenMiB))
        ))
        XCTAssertNil(first.error)
        let afterFirst = try XCTUnwrap(first.lastState)

        let second = await collectRun([
            RunStartedEvent(threadId: "t1", runId: "r2"),
            Self.copyOfS(to: "t2"),
            RunFinishedEvent(threadId: "t1", runId: "r2"),
        ].asyncStream.applyEvents(input: RunAgentInput(threadId: "t1", runId: "r2", state: afterFirst)))

        XCTAssertNil(second.error, "A new run must start with a new copy size budget")
        let afterSecond = try XCTUnwrap(second.lastState)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: afterSecond) as? [String: Any])
        XCTAssertNotNil(json["t1"])
        XCTAssertNotNil(json["t2"])
    }

    // MARK: - StateManager

    func testStateManagerSnapshotDoesNotResetTheSizeBudget() async throws {
        let manager = StateManager()
        let state = Self.state(withStringOf: Self.tenMiB)
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: state))
        try await manager.handleDelta(Self.copyOfS(to: "t1"))
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: state))

        do {
            try await manager.handleDelta(Self.copyOfS(to: "t2"))
            XCTFail("The copy after the snapshot was applied in a budget the snapshot should have kept")
        } catch {
            assertCopySizeBudgetExceeded(error)
        }

        let after = await manager.getState()
        XCTAssertEqual(after, state, "A failed delta must leave the state unchanged")
    }

    func testStateManagerResetCopyBudgetStartsANewSizeBudget() async throws {
        let manager = StateManager()
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.state(withStringOf: Self.tenMiB)))
        try await manager.handleDelta(Self.copyOfS(to: "t1"))

        await manager.resetCopyBudget()
        try await manager.handleDelta(Self.copyOfS(to: "t2"))

        let state = await manager.getState()
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: state) as? [String: Any])
        XCTAssertNotNil(json["t1"])
        XCTAssertNotNil(json["t2"])
    }

    // MARK: - Helpers

    /// `{"s":"<length bytes>"}`.
    private static func state(withStringOf length: Int) -> Data {
        Data(#"{"s":""#.utf8) + Data(repeating: UInt8(ascii: "a"), count: length) + Data(#""}"#.utf8)
    }

    private struct RunOutcome {
        var states: [AgentState] = []
        var error: Error?

        var lastState: State? { states.last(where: { $0.state != nil })?.state }
    }

    private func collectRun(_ stream: AsyncThrowingStream<AgentState, Error>) async -> RunOutcome {
        var outcome = RunOutcome()
        do {
            for try await state in stream {
                outcome.states.append(state)
            }
        } catch {
            outcome.error = error
        }
        return outcome
    }
}

/// Asserts that `error` is ``PatchApplicator/PatchError/copySizeBudgetExceeded``.
func assertCopySizeBudgetExceeded(_ error: Error, file: StaticString = #filePath, line: UInt = #line) {
    guard case .copySizeBudgetExceeded = error as? PatchApplicator.PatchError else {
        XCTFail("Expected PatchError.copySizeBudgetExceeded, got: \(error)", file: file, line: line)
        return
    }
}

/// True for the patch failure that the copy size budget raises.
func isCopySizeBudgetFailure(_ error: Error) -> Bool {
    guard let patchError = error as? PatchApplicator.PatchError else { return false }
    return patchError.localizedDescription == "JSON Patch copy size budget exceeded"
}
