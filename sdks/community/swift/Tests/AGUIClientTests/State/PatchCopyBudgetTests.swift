// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
@testable import AGUIClient
import XCTest

/// Tests for the copy budget of JSON Patch application.
///
/// A `copy` writes a duplicate of its source. Copying a value into itself, or
/// two values into each other in turn, doubles the document while the patch
/// grows by about 40 bytes, so a patch of a few dozen copies describes a
/// document of billions of values, which `PatchApplicator` then serializes.
/// The copies of one run may write 1,000,000 JSON values in all (objects,
/// arrays and scalars, the copied value itself included). A patch whose copy
/// does not fit fails and leaves the state unchanged.
final class PatchCopyBudgetTests: XCTestCase {
    /// JSON values that the copies of one run may write.
    private static let budget = 1_000_000

    /// `{"a":{}}`: 19 copies of `/a` into itself use 524,287 values of the
    /// budget and leave the document with 524,289 values. One more copy of
    /// `/a` writes 524,288 values, which no longer fit.
    private static let seed = Data(#"{"a":{}}"#.utf8)
    private static let valuesAfter19Copies = 524_289

    // MARK: - One patch

    func testRootCopiesCannotDoubleTheDocument() throws {
        // RFC 6901 names the whole document "". PatchApplicator rejects that
        // path, so the root cannot be copied at all and 21 root copies fail at
        // the first. Should the root become addressable, the copy budget must
        // still stop them.
        let patch = CopyPatches.rootCopies(count: 21)

        XCTAssertThrowsError(try PatchApplicator().apply(patch: patch, to: Data(#"{"x":1}"#.utf8))) { error in
            XCTAssertTrue(error is PatchApplicator.PatchError, "Unexpected error: \(error)")
        }
    }

    func testCopiesOfAValueIntoItselfStopAtTheBudget() throws {
        // Each copy doubles /a: after 21 copies it would hold 2^21 values.
        let patch = CopyPatches.selfCopies(of: "/a", keys: 0 ..< 21)

        try assertCopyBudgetRejects(patch, state: Self.seed)
    }

    func testAlternatingCopiesStopAtTheBudget() throws {
        // No copy is written inside its own source: /a goes to a fresh key of
        // /c, then /c to a fresh key of /a. The pair still grows the document
        // by a factor of about 2.6; 14 pairs would make 1,346,270 values.
        let patch = CopyPatches.alternatingCopies(rounds: 14)

        try assertCopyBudgetRejects(patch, state: Data(#"{"a":{},"c":{}}"#.utf8))
    }

    func testSmallCopiesAreApplied() throws {
        // 1,000 copies of a 3-value object write 3,000 values.
        let state = Data(#"{"user":{"name":"alice","age":30},"backups":{}}"#.utf8)
        let operations = (0 ..< 1_000).map { index in
            #"{"op":"copy","from":"/user","path":"/backups/b\#(index)"}"#
        }
        let patch = Data("[\(operations.joined(separator: ","))]".utf8)

        let result = try PatchApplicator().apply(patch: patch, to: state)

        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: result) as? [String: Any])
        let backups = try XCTUnwrap(json["backups"] as? [String: Any])
        XCTAssertEqual(backups.count, 1_000)
        let last = try XCTUnwrap(backups["b999"] as? [String: Any])
        XCTAssertEqual(last["name"] as? String, "alice")
        XCTAssertEqual(last["age"] as? Int, 30)
        XCTAssertEqual(try jsonValueCount(result), 3 + 1 + 1 + 3_000)
    }

    // MARK: - Budget accounting

    func testACopyIsChargedEveryValueItWrites() throws {
        // The copied object, the array in it and the array's two numbers.
        var budget = PatchApplicator.CopyBudget()

        _ = try PatchApplicator().apply(
            patch: Data(#"[{"op":"copy","from":"/source","path":"/target"}]"#.utf8),
            to: Data(#"{"source":{"x":[1,2]}}"#.utf8),
            copyBudget: &budget
        )

        XCTAssertEqual(budget.remaining, PatchApplicator.CopyBudget.limit - 4)
    }

    func testCopiesThatFillTheBudgetExactlyFit() throws {
        // An array of 999,999 numbers is 1,000,000 values with the array itself.
        var budget = PatchApplicator.CopyBudget()

        try budget.charge(forCopyOf: [Any](repeating: 0, count: 999_999))
        XCTAssertEqual(budget.remaining, 0)

        // One value more does not fit.
        XCTAssertThrowsError(try budget.charge(forCopyOf: 0)) { error in
            assertCopyBudgetExceeded(error)
        }
    }

    func testACopyThatDoesNotFitUsesUpTheBudgetOfTheRun() throws {
        var budget = PatchApplicator.CopyBudget()

        XCTAssertThrowsError(try PatchApplicator().apply(
            patch: CopyPatches.selfCopies(of: "/a", keys: 0 ..< 21),
            to: Self.seed,
            copyBudget: &budget
        )) { error in
            assertCopyBudgetExceeded(error)
        }

        // Every later copy of the run fails, however small.
        XCTAssertEqual(budget.remaining, 0)
        XCTAssertThrowsError(try PatchApplicator().apply(
            patch: Data(#"[{"op":"copy","from":"/n","path":"/m"}]"#.utf8),
            to: Data(#"{"n":0}"#.utf8),
            copyBudget: &budget
        )) { error in
            assertCopyBudgetExceeded(error)
        }
    }

    func testCopiesOfAFailedPatchStayCharged() throws {
        var budget = PatchApplicator.CopyBudget()
        let patch = Data("""
        [{"op":"copy","from":"/source","path":"/target"},{"op":"remove","path":"/missing"}]
        """.utf8)

        XCTAssertThrowsError(try PatchApplicator().apply(
            patch: patch,
            to: Data(#"{"source":{"x":[1,2]}}"#.utf8),
            copyBudget: &budget
        ))

        XCTAssertEqual(budget.remaining, PatchApplicator.CopyBudget.limit - 4)
    }

    func testApplyWithoutABudgetGivesEachPatchABudgetOfItsOwn() throws {
        // Each patch uses 524,287 values of a budget: two fit only in two budgets.
        let applicator = PatchApplicator()
        let first = CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "first")
        let second = CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "second")

        let state = try applicator.apply(patch: second, to: applicator.apply(patch: first, to: Self.seed))
        XCTAssertEqual(try markers(in: state), ["first", "second"])

        var budget = PatchApplicator.CopyBudget()
        let afterFirst = try applicator.apply(patch: first, to: Self.seed, copyBudget: &budget)
        XCTAssertThrowsError(try applicator.apply(patch: second, to: afterFirst, copyBudget: &budget)) { error in
            assertCopyBudgetExceeded(error)
        }
    }

    func testValueCountCountsSharedStorageEachTimeItOccurs() {
        let shared: [Any] = [1, 2, 3]
        let value: [String: Any] = ["l": shared, "r": shared]

        XCTAssertEqual(PatchApplicator.CopyBudget.valueCount(of: value, stoppingAfter: 100), 9)
    }

    func testValueCountStopsOncePastTheLimit() {
        // 60 levels that each hold the level below twice: 2^61 - 1 values as
        // written, 61 dictionaries as stored. A full count would never end.
        var value: Any = [String: Any]()
        for _ in 0 ..< 60 {
            value = ["l": value, "r": value]
        }

        let count = PatchApplicator.CopyBudget.valueCount(of: value, stoppingAfter: 1_000)

        XCTAssertGreaterThan(count, 1_000)
        XCTAssertLessThanOrEqual(count, 1_002)
    }

    func testCopyBudgetErrorNamesTheBudget() {
        let error = PatchApplicator.PatchError.copyBudgetExceeded(limit: PatchApplicator.CopyBudget.limit)

        XCTAssertEqual(
            error.errorDescription,
            "Copy budget exceeded: the copy operations of this run would write more than 1000000 JSON values"
        )
    }

    // MARK: - A run (applyEvents)

    func testStateDeltasOfARunShareOneBudget() async throws {
        let input = RunAgentInput(threadId: "t1", runId: "r1", state: Self.seed)
        let events: [any AGUIEvent] = [
            RunStartedEvent(threadId: "t1", runId: "r1"),
            StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 0 ..< 19)),
            StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 19 ..< 20)),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
        ]

        let outcome = await collect(events.asyncStream.applyEvents(input: input))

        try assertRunStopsAtTheBudget(outcome, valuesLeft: Self.valuesAfter19Copies)
    }

    func testRunStartedInTheStreamDoesNotResetTheBudget() async throws {
        // The server can send RUN_STARTED at will; only the client starts a run.
        let input = RunAgentInput(threadId: "t1", runId: "r1", state: Self.seed)
        let events: [any AGUIEvent] = [
            RunStartedEvent(threadId: "t1", runId: "r1"),
            StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 0 ..< 19)),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
            RunStartedEvent(threadId: "t1", runId: "r2"),
            StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 19 ..< 20)),
            RunFinishedEvent(threadId: "t1", runId: "r2"),
        ]

        let outcome = await collect(events.asyncStream.applyEvents(input: input))

        try assertRunStopsAtTheBudget(outcome, valuesLeft: Self.valuesAfter19Copies)
    }

    func testEachRunStartsANewBudget() async throws {
        // Each run's copies use 524,287 values of a budget: the two runs
        // together would not fit in one.
        let first = await collect([
            RunStartedEvent(threadId: "t1", runId: "r1"),
            StateDeltaEvent(delta: CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "first")),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
        ].asyncStream.applyEvents(input: RunAgentInput(threadId: "t1", runId: "r1", state: Self.seed)))
        XCTAssertNil(first.error)
        let stateAfterFirstRun = try XCTUnwrap(first.lastState)

        // The second run starts from the state the first one left, as a client
        // sends it back.
        let second = await collect([
            RunStartedEvent(threadId: "t1", runId: "r2"),
            StateDeltaEvent(delta: CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "second")),
            RunFinishedEvent(threadId: "t1", runId: "r2"),
        ].asyncStream.applyEvents(input: RunAgentInput(threadId: "t1", runId: "r2", state: stateAfterFirstRun)))

        XCTAssertNil(second.error, "A new run must start with a new copy budget")
        XCTAssertEqual(try markers(in: XCTUnwrap(second.lastState)), ["first", "second"])
    }

    // MARK: - StateManager

    func testStateManagerDeltasShareOneBudget() async throws {
        let manager = StateManager()
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.seed))
        try await manager.handleDelta(StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 0 ..< 19)))
        let stateBefore = await manager.getState()

        do {
            try await manager.handleDelta(StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 19 ..< 20)))
            let state = await manager.getState()
            XCTFail("The delta was applied: the state grew to \(try jsonValueCount(state)) JSON values")
        } catch {
            XCTAssertTrue(isCopyBudgetFailure(error), "Expected the copy budget failure, got: \(error)")
        }

        let stateAfter = await manager.getState()
        XCTAssertEqual(stateAfter, stateBefore, "A failed delta must leave the state unchanged")
    }

    func testStateManagerSnapshotDoesNotResetTheBudget() async throws {
        // A snapshot is a server event, so it keeps the budget.
        let manager = StateManager()
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.seed))
        try await manager.handleDelta(StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 0 ..< 19)))
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.seed))

        do {
            try await manager.handleDelta(StateDeltaEvent(delta: CopyPatches.selfCopies(of: "/a", keys: 0 ..< 19)))
            XCTFail("The copies after the snapshot were applied in the budget the snapshot should have kept")
        } catch {
            XCTAssertTrue(isCopyBudgetFailure(error), "Expected the copy budget failure, got: \(error)")
        }

        let state = await manager.getState()
        XCTAssertEqual(state, Self.seed, "A failed delta must leave the state unchanged")
    }

    func testStateManagerResetStartsANewBudget() async throws {
        // Each delta's copies use 524,287 values of a budget: the two deltas
        // together would not fit in one.
        let manager = StateManager()
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.seed))
        try await manager.handleDelta(StateDeltaEvent(
            delta: CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "first")
        ))

        await manager.reset()
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.seed))
        try await manager.handleDelta(StateDeltaEvent(
            delta: CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "second")
        ))

        let state = await manager.getState()
        XCTAssertEqual(try markers(in: state), ["second"])
    }

    func testStateManagerResetCopyBudgetStartsANewBudget() async throws {
        // The client keeps the state across runs and starts a new budget.
        let manager = StateManager()
        await manager.handleSnapshot(StateSnapshotEvent(snapshot: Self.seed))
        try await manager.handleDelta(StateDeltaEvent(
            delta: CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "first")
        ))

        await manager.resetCopyBudget()
        try await manager.handleDelta(StateDeltaEvent(
            delta: CopyPatches.selfCopiesUndone(of: "/a", keys: 0 ..< 19, marker: "second")
        ))

        let state = await manager.getState()
        XCTAssertEqual(try markers(in: state), ["first", "second"])
    }

    // MARK: - Helpers

    private func assertCopyBudgetExceeded(_ error: Error, file: StaticString = #filePath, line: UInt = #line) {
        guard case .copyBudgetExceeded(let limit) = error as? PatchApplicator.PatchError else {
            XCTFail("Expected PatchError.copyBudgetExceeded, got: \(error)", file: file, line: line)
            return
        }
        XCTAssertEqual(limit, PatchApplicator.CopyBudget.limit, file: file, line: line)
    }

    private struct RunOutcome {
        var states: [AgentState] = []
        var error: Error?

        /// The state of the last emission that carried one.
        var lastState: State? { states.last(where: { $0.state != nil })?.state }
    }

    private func collect(_ stream: AsyncThrowingStream<AgentState, Error>) async -> RunOutcome {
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

    /// Applies `patch` to `state` and asserts that the copy budget rejects it.
    /// When the patch is applied instead, the failure reports how large the
    /// state grew.
    private func assertCopyBudgetRejects(
        _ patch: Data,
        state: Data,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let clock = ContinuousClock()
        let start = clock.now
        let result: Data
        do {
            result = try PatchApplicator().apply(patch: patch, to: state)
        } catch {
            XCTAssertTrue(
                isCopyBudgetFailure(error),
                "Expected the copy budget failure, got: \(error)",
                file: file,
                line: line
            )
            return
        }
        let elapsed = start.duration(to: clock.now)
        let values = try jsonValueCount(result)
        XCTAssertLessThanOrEqual(
            values,
            Self.budget,
            "A \(patch.count)-byte patch was applied: the state grew to \(values) JSON values "
                + "(\(result.count) bytes encoded) in \(elapsed)",
            file: file,
            line: line
        )
    }

    /// Asserts that the run failed with the copy budget failure and that the
    /// failed patch left the state with `valuesLeft` values.
    private func assertRunStopsAtTheBudget(
        _ outcome: RunOutcome,
        valuesLeft: Int,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let state = try XCTUnwrap(outcome.lastState, file: file, line: line)
        let values = try jsonValueCount(state)
        if let error = outcome.error {
            XCTAssertTrue(
                isCopyBudgetFailure(error),
                "Expected the copy budget failure, got: \(error)",
                file: file,
                line: line
            )
        } else {
            XCTFail(
                "The run applied every copy: its state grew to \(values) JSON values "
                    + "(\(state.count) bytes encoded)",
                file: file,
                line: line
            )
        }
        XCTAssertEqual(values, valuesLeft, "A failed patch must leave the state unchanged", file: file, line: line)
    }
}

// MARK: - Shared helpers

/// JSON Patches made of copy operations.
enum CopyPatches {
    /// Copies of `pointer` into itself, one per key: each doubles the value.
    static func selfCopies(of pointer: String, keys: Range<Int>) -> Data {
        patch(keys.map { #"{"op":"copy","from":"\#(pointer)","path":"\#(pointer)/k\#($0)"}"# })
    }

    /// The copies of `selfCopies(of:keys:)`, then the removal of each: the
    /// copies use as much of the budget, but the value is left as it was, so
    /// the state stays small. Ends by setting `/<marker>` to true, which shows
    /// that the whole patch was applied.
    static func selfCopiesUndone(of pointer: String, keys: Range<Int>, marker: String) -> Data {
        let copies = keys.map { #"{"op":"copy","from":"\#(pointer)","path":"\#(pointer)/k\#($0)"}"# }
        let removals = keys.map { #"{"op":"remove","path":"\#(pointer)/k\#($0)"}"# }
        return patch(copies + removals + [#"{"op":"add","path":"/\#(marker)","value":true}"#])
    }

    /// Copies of the whole document ("") to new top-level keys.
    static func rootCopies(count: Int) -> Data {
        patch((0 ..< count).map { #"{"op":"copy","from":"","path":"/k\#($0)"}"# })
    }

    /// `/a` to a fresh key of `/c`, then `/c` to a fresh key of `/a`, `rounds`
    /// times. No copy is written inside its own source.
    static func alternatingCopies(rounds: Int) -> Data {
        patch((0 ..< rounds).flatMap { round in
            [
                #"{"op":"copy","from":"/a","path":"/c/d\#(round)"}"#,
                #"{"op":"copy","from":"/c","path":"/a/e\#(round)"}"#,
            ]
        })
    }

    private static func patch(_ operations: [String]) -> Data {
        Data("[\(operations.joined(separator: ","))]".utf8)
    }
}

/// True for the patch failure that the copy budget raises.
func isCopyBudgetFailure(_ error: Error) -> Bool {
    guard let patchError = error as? PatchApplicator.PatchError else { return false }
    let message = patchError.localizedDescription
    return message.localizedCaseInsensitiveContains("copy budget") && message.contains("1000000")
}

/// The markers that `CopyPatches.selfCopiesUndone` set in the object `data`,
/// sorted. Fails unless `/a` was left as `{}`.
func markers(in data: Data, file: StaticString = #filePath, line: UInt = #line) throws -> [String] {
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any], file: file, line: line)
    let value = try XCTUnwrap(object["a"] as? [String: Any], file: file, line: line)
    XCTAssertTrue(value.isEmpty, "The copies were not undone", file: file, line: line)
    return object.filter { $0.value as? Bool == true }.map(\.key).sorted()
}

/// The number of JSON values in `data`: objects, arrays and scalars, the root
/// included.
func jsonValueCount(_ data: Data) throws -> Int {
    var count = 0
    var pending: [Any] = [try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)]
    while let value = pending.popLast() {
        count += 1
        if let object = value as? [String: Any] {
            pending.append(contentsOf: object.values)
        } else if let array = value as? [Any] {
            pending.append(contentsOf: array)
        }
    }
    return count
}
