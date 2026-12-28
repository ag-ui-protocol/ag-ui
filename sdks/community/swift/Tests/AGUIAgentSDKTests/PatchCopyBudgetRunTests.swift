// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUIClient
import AGUICore
import XCTest
@testable import AGUIAgentSDK

/// Tests that the copy budget of JSON Patch application lasts exactly one
/// client run in `AbstractAgent.runAgent` and `StatefulAgUiAgent.sendMessage`.
///
/// The copies of a run may write 1,000,000 JSON values in all. With the state
/// `{"a":{}}`, 19 copies of `/a` into itself use 524,287 values of the budget
/// and leave 524,289 values in the state; the 20th copy of `/a` writes 524,288
/// values, which fit only in a new budget.
final class PatchCopyBudgetRunTests: XCTestCase {
    private static let seed = Data(#"{"a":{}}"#.utf8)
    private static let valuesAfter19Copies = 524_289

    // MARK: - AbstractAgent.runAgent

    func testRunAgentFailsWhenTheCopiesOfARunPassTheBudget() async throws {
        let transport = MockAgentTransport()
        await transport.enqueue([
            RunStartedEvent(threadId: "t1", runId: "r1"),
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopies(keys: 0 ..< 19)),
            StateDeltaEvent(delta: selfCopies(keys: 19 ..< 20)),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
        ])
        let agent = AbstractAgent(transport: transport)

        do {
            try await agent.runAgent()
            let state = await agent.state
            XCTFail("runAgent applied every copy: the state grew to \(try jsonValueCount(state)) JSON values")
        } catch {
            XCTAssertTrue(isCopyBudgetFailure(error), "Expected the copy budget failure, got: \(error)")
        }

        let state = await agent.state
        XCTAssertEqual(try jsonValueCount(state), Self.valuesAfter19Copies)
    }

    func testRunAgentKeepsTheBudgetAcrossRunStartedEvents() async throws {
        // One client run whose stream holds two server runs. A snapshot
        // replaces the state, but neither it nor RUN_STARTED resets the budget.
        let transport = MockAgentTransport()
        await transport.enqueue([
            RunStartedEvent(threadId: "t1", runId: "r1"),
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopies(keys: 0 ..< 19)),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
            RunStartedEvent(threadId: "t1", runId: "r2"),
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopies(keys: 0 ..< 19)),
            RunFinishedEvent(threadId: "t1", runId: "r2"),
        ])
        let agent = AbstractAgent(transport: transport)

        do {
            try await agent.runAgent()
            XCTFail("runAgent applied the copies of the second RUN_STARTED in a new budget")
        } catch {
            XCTAssertTrue(isCopyBudgetFailure(error), "Expected the copy budget failure, got: \(error)")
        }

        let state = await agent.state
        XCTAssertEqual(state, Self.seed, "A failed patch must leave the state unchanged")
    }

    func testEachRunAgentCallStartsANewBudget() async throws {
        // Each run's copies use 524,287 values of a budget: the two runs
        // together would not fit in one.
        let transport = MockAgentTransport()
        for runId in ["r1", "r2"] {
            await transport.enqueue([
                RunStartedEvent(threadId: "t1", runId: runId),
                StateSnapshotEvent(snapshot: Self.seed),
                StateDeltaEvent(delta: selfCopiesUndone(keys: 0 ..< 19, marker: runId)),
                RunFinishedEvent(threadId: "t1", runId: runId),
            ])
        }
        let agent = AbstractAgent(transport: transport)

        try await agent.runAgent()
        try await agent.runAgent()

        let state = await agent.state
        XCTAssertEqual(try markers(in: state), ["r2"])
    }

    // MARK: - StatefulAgUiAgent

    func testStatefulAgentSkipsADeltaWhoseCopiesPassTheBudget() async throws {
        // 21 copies of /a into itself would make it 2^21 values.
        let (agent, transport) = makeStatefulAgent()
        await transport.setMockEvents([
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopies(keys: 0 ..< 21)),
        ])

        try await send(to: agent)

        let state = try await stateSentInNextRun(by: agent, transport: transport)
        if state != Self.seed {
            XCTFail(
                "The delta was applied: the state grew to \(try jsonValueCount(state)) JSON values "
                    + "(\(state.count) bytes encoded)"
            )
        }
    }

    func testStatefulAgentDeltasOfARunShareOneBudget() async throws {
        let (agent, transport) = makeStatefulAgent()
        await transport.setMockEvents([
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopies(keys: 0 ..< 19)),
            StateDeltaEvent(delta: selfCopies(keys: 19 ..< 20)),
        ])

        try await send(to: agent)

        let state = try await stateSentInNextRun(by: agent, transport: transport)
        XCTAssertEqual(try jsonValueCount(state), Self.valuesAfter19Copies)
    }

    func testStatefulAgentKeepsTheBudgetAcrossRunStartedEvents() async throws {
        let (agent, transport) = makeStatefulAgent()
        await transport.setMockEvents([
            RunStartedEvent(threadId: "t1", runId: "r1"),
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopies(keys: 0 ..< 19)),
            RunFinishedEvent(threadId: "t1", runId: "r1"),
            RunStartedEvent(threadId: "t1", runId: "r2"),
            StateDeltaEvent(delta: selfCopies(keys: 19 ..< 20)),
            RunFinishedEvent(threadId: "t1", runId: "r2"),
        ])

        try await send(to: agent)

        let state = try await stateSentInNextRun(by: agent, transport: transport)
        XCTAssertEqual(try jsonValueCount(state), Self.valuesAfter19Copies)
    }

    func testEachStatefulAgentRunStartsANewBudget() async throws {
        // Each run's copies use 524,287 values of a budget: the two runs
        // together would not fit in one. The agent skips a delta that fails, so
        // the markers show which deltas were applied.
        let (agent, transport) = makeStatefulAgent()
        await transport.setMockEvents([
            StateSnapshotEvent(snapshot: Self.seed),
            StateDeltaEvent(delta: selfCopiesUndone(keys: 0 ..< 19, marker: "first")),
        ])
        try await send(to: agent)

        // The next run continues from the state the first one left.
        await transport.setMockEvents([
            StateDeltaEvent(delta: selfCopiesUndone(keys: 0 ..< 19, marker: "second")),
        ])
        try await send(to: agent)

        let state = try await stateSentInNextRun(by: agent, transport: transport)
        XCTAssertEqual(try markers(in: state), ["first", "second"])
    }

    // MARK: - Helpers

    private func makeStatefulAgent() -> (StatefulAgUiAgent, CapturingTransport) {
        let transport = CapturingTransport()
        let config = StatefulAgUiAgentConfig(baseURL: URL(string: "https://placeholder.local")!)
        return (StatefulAgUiAgent(transport: transport, config: config), transport)
    }

    private func send(to agent: StatefulAgUiAgent) async throws {
        let stream = try await agent.sendMessage(
            message: "Hi",
            threadId: "t1",
            state: nil,
            includeSystemPrompt: false
        )
        for try await _ in stream {}
    }

    /// The state the agent sends with its next run: the state it kept.
    private func stateSentInNextRun(
        by agent: StatefulAgUiAgent,
        transport: CapturingTransport
    ) async throws -> State {
        await transport.setMockEvents([])
        try await send(to: agent)
        let inputs = await transport.capturedInputs
        return try XCTUnwrap(inputs.last).state
    }

    /// Copies of `/a` into itself, one per key: each doubles `/a`.
    private func selfCopies(keys: Range<Int>) -> Data {
        let operations = keys.map { #"{"op":"copy","from":"/a","path":"/a/k\#($0)"}"# }
        return Data("[\(operations.joined(separator: ","))]".utf8)
    }

    /// The copies of `selfCopies(keys:)`, then the removal of each: the copies
    /// use as much of the budget, but `/a` is left as it was, so the state
    /// stays small. Ends by setting `/<marker>` to true, which shows that the
    /// whole patch was applied.
    private func selfCopiesUndone(keys: Range<Int>, marker: String) -> Data {
        let copies = keys.map { #"{"op":"copy","from":"/a","path":"/a/k\#($0)"}"# }
        let removals = keys.map { #"{"op":"remove","path":"/a/k\#($0)"}"# }
        let operations = copies + removals + [#"{"op":"add","path":"/\#(marker)","value":true}"#]
        return Data("[\(operations.joined(separator: ","))]".utf8)
    }

    /// The markers that `selfCopiesUndone(keys:marker:)` set in the object
    /// `data`, sorted. Fails unless `/a` was left as `{}`.
    private func markers(in data: Data) throws -> [String] {
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let value = try XCTUnwrap(object["a"] as? [String: Any])
        XCTAssertTrue(value.isEmpty, "The copies were not undone")
        return object.filter { $0.value as? Bool == true }.map(\.key).sorted()
    }

    /// True for the patch failure that the copy budget raises.
    private func isCopyBudgetFailure(_ error: Error) -> Bool {
        guard let patchError = error as? PatchApplicator.PatchError else { return false }
        let message = patchError.localizedDescription
        return message.localizedCaseInsensitiveContains("copy budget") && message.contains("1000000")
    }

    /// The number of JSON values in `data`: objects, arrays and scalars, the
    /// root included.
    private func jsonValueCount(_ data: Data) throws -> Int {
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
}
