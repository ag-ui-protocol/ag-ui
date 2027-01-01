// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

@testable import AGUIAgentSDK
import AGUIClient
import AGUICore
import AGUITools
import XCTest

// MARK: - Test doubles

/// Replies to each run with the next scripted event list (the last one repeats) and
/// records every input, so tests can count requests and inspect what was sent.
private actor ScriptedTransport: AgentTransport {
    private var scripts: [[any AGUIEvent]]
    private(set) var inputs: [RunAgentInput] = []

    init(_ scripts: [[any AGUIEvent]]) {
        self.scripts = scripts
    }

    nonisolated func run(input: RunAgentInput) -> AsyncThrowingStream<any AGUIEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                let events = await self.next(for: input)
                for event in events {
                    continuation.yield(event)
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func next(for input: RunAgentInput) -> [any AGUIEvent] {
        inputs.append(input)
        return scripts.count > 1 ? scripts.removeFirst() : (scripts.first ?? [])
    }
}

/// Sends `events`, waits for `beforeFailing`, then ends the stream with `error`.
private struct FailingTransport: AgentTransport {
    let events: [any AGUIEvent]
    let error: any Error
    let beforeFailing: @Sendable (RunAgentInput) async -> Void

    func run(input: RunAgentInput) -> AsyncThrowingStream<any AGUIEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                for event in events {
                    continuation.yield(event)
                }
                await beforeFailing(input)
                continuation.finish(throwing: error)
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

private actor FailsWhenCancelled {
    private var events: [any AGUIEvent]
    private(set) var isWaiting = false

    init(_ events: [any AGUIEvent]) {
        self.events = events
    }

    func next() async throws -> (any AGUIEvent)? {
        guard events.isEmpty else { return events.removeFirst() }
        isWaiting = true
        while !Task.isCancelled {
            await Task.yield()
        }
        throw StreamFailure()
    }
}

/// Holds the agent under test, for test doubles created before it.
private actor AgentBox {
    var agent: StatefulAgUiAgent?

    func set(_ agent: StatefulAgUiAgent) {
        self.agent = agent
    }
}

private struct StreamFailure: Error, Equatable {}

/// A client-side tool that clears its thread once its call is in the history, as a user
/// clearing the chat while the tool runs.
private actor ClearingChartTool: ToolExecutor {
    let tool = Tool(name: "barChart", description: "Shows a bar chart", parameters: Data("{}".utf8))
    private let box: AgentBox

    init(box: AgentBox) {
        self.box = box
    }

    func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
        for _ in 0 ..< 1000 {
            if let agent = await box.agent,
               await agent.history(for: "t1").contains(where: { ($0 as? AssistantMessage)?.toolCalls != nil })
            {
                await agent.clearHistory(threadId: "t1")
                break
            }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        return .success(content: "")
    }

    nonisolated func validate(toolCall _: ToolCall) -> ToolValidationResult {
        .valid
    }

    nonisolated func maximumExecutionTime() -> Duration? {
        nil
    }
}

/// A client-side tool whose execution clears its thread right before returning, while its
/// call is still pending (not yet recorded).
private actor ClearOnReturnChartTool: ToolExecutor {
    let tool = Tool(name: "barChart", description: "Shows a bar chart", parameters: Data("{}".utf8))
    private let box: AgentBox

    init(box: AgentBox) {
        self.box = box
    }

    func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
        await box.agent?.clearHistory(threadId: "t1")
        return .success(content: "")
    }

    nonisolated func validate(toolCall _: ToolCall) -> ToolValidationResult {
        .valid
    }

    nonisolated func maximumExecutionTime() -> Duration? {
        nil
    }
}

/// A client-side tool that records the arguments it was called with.
private actor RecordingChartTool: ToolExecutor {
    let tool = Tool(
        name: "barChart",
        description: "Shows a bar chart",
        parameters: Data(#"{"type":"object","properties":{"title":{"type":"string"}}}"#.utf8)
    )
    private(set) var receivedArguments: [String] = []
    private let result: ToolExecutionResult

    init(result: ToolExecutionResult = .success(content: "")) {
        self.result = result
    }

    func execute(context: ToolExecutionContext) async throws -> ToolExecutionResult {
        receivedArguments.append(context.toolCall.function.arguments)
        return result
    }

    nonisolated func validate(toolCall _: ToolCall) -> ToolValidationResult {
        .valid
    }

    nonisolated func maximumExecutionTime() -> Duration? {
        nil
    }
}

private actor HeldChartTool: ToolExecutor {
    let tool = Tool(name: "barChart", description: "Shows a bar chart", parameters: Data("{}".utf8))
    private var isReleased = false
    private(set) var isRunning = false

    func release() {
        isReleased = true
    }

    func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
        isRunning = true
        for _ in 0 ..< 5000 where !isReleased {
            try await Task.sleep(nanoseconds: 1_000_000)
        }
        return .success(content: "drawn")
    }
}

private struct QuickTableTool: ToolExecutor {
    let tool = Tool(name: "table", description: "Shows a table", parameters: Data("{}".utf8))

    func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
        .success(content: "listed")
    }
}

// MARK: - StatefulAgUiAgentToolTests

final class StatefulAgUiAgentToolTests: XCTestCase {
    // MARK: Event scripts

    private let chartArgs = #"{"title":"Tasks by status"}"#

    private func run(_ id: String, _ body: [any AGUIEvent]) -> [any AGUIEvent] {
        [RunStartedEvent(threadId: "t1", runId: id)] + body + [RunFinishedEvent(threadId: "t1", runId: id)]
    }

    private func toolCall(_ id: String, _ name: String, args: String, parent: String? = nil) -> [any AGUIEvent] {
        [
            ToolCallStartEvent(toolCallId: id, toolCallName: name, parentMessageId: parent),
            ToolCallArgsEvent(toolCallId: id, delta: args),
            ToolCallEndEvent(toolCallId: id),
        ]
    }

    private func text(_ id: String, _ content: String) -> [any AGUIEvent] {
        [
            TextMessageStartEvent(messageId: id),
            TextMessageContentEvent(messageId: id, delta: content),
            TextMessageEndEvent(messageId: id),
        ]
    }

    // MARK: Helpers

    private func makeAgent(
        scripts: [[any AGUIEvent]],
        tool: RecordingChartTool = RecordingChartTool(),
        configure: (inout StatefulAgUiAgentConfig) -> Void = { _ in }
    ) async throws -> (StatefulAgUiAgent, ScriptedTransport) {
        let registry = DefaultToolRegistry()
        try await registry.register(executor: tool)
        var config = StatefulAgUiAgentConfig(baseURL: URL(string: "https://placeholder.local")!)
        config.toolRegistry = registry
        configure(&config)
        let transport = ScriptedTransport(scripts)
        return (StatefulAgUiAgent(transport: transport, config: config), transport)
    }

    @discardableResult
    private func drain(_ stream: AsyncThrowingStream<any AGUIEvent, Error>) async throws -> [any AGUIEvent] {
        var events: [any AGUIEvent] = []
        for try await event in stream {
            events.append(event)
        }
        return events
    }

    // MARK: - Default

    func test_toolResultMode_defaultsToFollowUpRun() throws {
        let config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        XCTAssertEqual(config.toolResultMode, .followUpRun)
    }

    // MARK: - (a) Server-side tools are not executed

    func test_serverSideToolCall_isNotExecuted_andSendsNoExtraRequest() async throws {
        // Given: the agent calls its own tool "aggregate" and answers in text
        let tool = RecordingChartTool()
        let (agent, transport) = try await makeAgent(
            scripts: [run("r1",
                          toolCall("s1", "aggregate", args: #"{"by":"status"}"#)
                              + [ToolCallResultEvent(messageId: "m1", toolCallId: "s1", content: #"{"total":3}"#)]
                              + text("a1", "There are 3."))],
            tool: tool
        )

        // When (default mode, followUpRun)
        try await drain(agent.chat(message: "How many?", threadId: "t1"))

        // Then: one request; the client tool never ran
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
        let calls = await tool.receivedArguments
        XCTAssertTrue(calls.isEmpty)

        // And the history is complete: call, its server result, the answer
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool, .assistant])
        XCTAssertEqual((history[1] as? AssistantMessage)?.toolCalls?.first?.function.name, "aggregate")
        XCTAssertEqual((history[2] as? ToolMessage)?.content, #"{"total":3}"#)
    }

    func test_mixedCalls_keepServerResultWithItsParent() async throws {
        let events = toolCall("b", "aggregate", args: "{}", parent: "a1")
            + toolCall("c", "barChart", args: chartArgs, parent: "a2")
            + [ToolCallResultEvent(messageId: "m1", toolCallId: "b", content: "3")]

        for limit in [0, 2] {
            let (agent, transport) = try await makeAgent(
                scripts: [run("r1", events), run("r2", [])],
                configure: { $0.maxHistoryLength = limit }
            )
            try await drain(agent.chat(message: "Chart", threadId: "t1"))

            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 2)
            let messages = try XCTUnwrap(inputs.last).messages
            let order = messages.compactMap { message in
                (message as? AssistantMessage)?.toolCalls?.first.map { "call-\($0.id)" }
                    ?? (message as? ToolMessage).map { "result-\($0.toolCallId)" }
            }
            let expected = limit == 0 ? ["call-b", "result-b", "call-c", "result-c"] : ["call-c", "result-c"]
            XCTAssertEqual(order, expected, "maxHistoryLength = \(limit)")
        }
    }

    func test_textStreamingAcrossABackendResult_isRecordedInFull() async throws {
        // Given: text a1 is streaming when the server answers its own tool call
        let events: [any AGUIEvent] = [
            TextMessageStartEvent(messageId: "a1"),
            TextMessageContentEvent(messageId: "a1", delta: "Checking"),
        ] + toolCall("s1", "lookup", args: "{}") + [
            ToolCallResultEvent(messageId: "m1", toolCallId: "s1", content: "sunny"),
            TextMessageContentEvent(messageId: "a1", delta: " the weather."),
            TextMessageEndEvent(messageId: "a1"),
        ]
        let (agent, _) = try await makeAgent(scripts: [run("r1", events)])

        // When
        try await drain(agent.chat(message: "Weather?", threadId: "t1"))

        // Then: a1 holds the whole text and the call, followed by the result
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        let message = try XCTUnwrap(history[1] as? AssistantMessage)
        XCTAssertEqual(message.id, "a1")
        XCTAssertEqual(message.content, "Checking the weather.")
        XCTAssertEqual(message.toolCalls?.map(\.id), ["s1"])
    }

    // MARK: - (b) recordOnly

    func test_recordOnly_sendsOneRequest_andRecordsCallAndResult() async throws {
        // Given
        let tool = RecordingChartTool()
        let (agent, transport) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs))],
            tool: tool,
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Show a bar chart", threadId: "t1"))

        // Then: exactly one request, carrying the tool definition
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
        XCTAssertEqual(inputs[0].tools.map(\.name), ["barChart"])

        // The executor got the streamed arguments
        let calls = await tool.receivedArguments
        XCTAssertEqual(calls, [chartArgs])

        // (c) History holds the call and its result, in order
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        let call = try XCTUnwrap((history[1] as? AssistantMessage)?.toolCalls?.first)
        XCTAssertEqual(call.id, "c1")
        XCTAssertEqual(call.function.name, "barChart")
        XCTAssertEqual(call.function.arguments, chartArgs)
        let result = try XCTUnwrap(history[2] as? ToolMessage)
        XCTAssertEqual(result.toolCallId, "c1")
        // (d) The executor's exact content, not "true"
        XCTAssertEqual(result.content, "")
    }

    func test_recordOnly_nextMessageCarriesCallAndResult() async throws {
        // Given: a chart run, then a normal question
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs)),
                run("r2", text("a2", "Sure.")),
            ],
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Show a bar chart", threadId: "t1"))
        try await drain(agent.chat(message: "Thanks", threadId: "t1"))

        // Then: the second request sends the complete conversation
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        XCTAssertEqual(inputs[1].messages.map(\.role), [.user, .assistant, .tool, .user])
    }

    // MARK: - (b) followUpRun

    func test_followUpRun_sendsFullHistoryAndTools_andStreamsItsEvents() async throws {
        // Given: the agent calls the chart tool, then comments on it in the follow-up run
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs)),
                run("r2", text("a2", "Here is your chart.")),
            ]
        )

        // When
        let events = try await drain(agent.chat(message: "Show a bar chart", threadId: "t1"))

        // Then: two requests; the follow-up has the whole conversation and the tools
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let followUp = inputs[1]
        XCTAssertEqual(followUp.messages.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual((followUp.messages[2] as? ToolMessage)?.toolCallId, "c1")
        XCTAssertEqual((followUp.messages[2] as? ToolMessage)?.content, "")
        XCTAssertEqual(followUp.tools.map(\.name), ["barChart"])
        XCTAssertEqual(followUp.threadId, inputs[0].threadId)
        XCTAssertNotEqual(followUp.runId, inputs[0].runId)
        XCTAssertEqual(followUp.parentRunId, inputs[0].runId)

        // The follow-up run's events reach the caller's stream
        XCTAssertEqual(events.filter { $0 is RunStartedEvent }.count, 2)
        let deltas = events.compactMap { ($0 as? TextMessageContentEvent)?.delta }
        XCTAssertEqual(deltas, ["Here is your chart."])

        // And the reply is in the history after the call and its result
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool, .assistant])
        XCTAssertEqual((history[3] as? AssistantMessage)?.content, "Here is your chart.")
    }

    func test_followUpRun_stopsAfterMaxFollowUpRuns() async throws {
        // Given: an agent that calls the tool on every run
        let (agent, transport) = try await makeAgent(
            scripts: [run("r", toolCall("c", "barChart", args: chartArgs))]
        )

        // When
        try await drain(agent.chat(message: "Loop", threadId: "t1"))

        // Then: the first run plus at most maxToolFollowUpRuns follow-ups
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1 + StatefulAgUiAgent.maxToolFollowUpRuns)
    }

    func test_cancelledOrInterruptedRun_forwardsFinishWithoutFollowingUp() async throws {
        let outcomes: [RunFinishedOutcome] = [
            .cancelled,
            .interrupt([Interrupt(id: "pending", reason: "input")]),
        ]
        for outcome in outcomes {
            let finish = RunFinishedEvent(threadId: "t1", runId: "r1", outcome: outcome)
            let first: [any AGUIEvent] = [RunStartedEvent(threadId: "t1", runId: "r1")]
                + toolCall("c1", "barChart", args: chartArgs)
                + [finish]
            let (agent, transport) = try await makeAgent(scripts: [first, run("r2", [])])

            let events = try await drain(agent.chat(message: "Chart", threadId: "t1"))
            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 1, "Unexpected follow-up for \(outcome)")
            XCTAssertEqual(events.compactMap { $0 as? RunFinishedEvent }, [finish])
        }
    }

    func test_streamEndingWithoutRunFinished_sendsNoFollowUp() async throws {
        // Given: the stream closes after the tool call, with no RUN_FINISHED
        let (agent, transport) = try await makeAgent(
            scripts: [
                [RunStartedEvent(threadId: "t1", runId: "r1")] + toolCall("c1", "barChart", args: chartArgs),
                run("r2", text("a2", "Done.")),
            ]
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
    }

    func test_runErrorThenSuccessfulRun_followsUpTheSuccessfulRun() async throws {
        // Given: one stream with a failed run, then a run that calls the tool and finishes
        let first: [any AGUIEvent] = [
            RunStartedEvent(threadId: "t1", runId: "r0"),
            RunErrorEvent(message: "Retrying"),
        ] + run("r1", toolCall("c1", "barChart", args: chartArgs))
        let (agent, transport) = try await makeAgent(scripts: [first, run("r2", text("a2", "Done."))])

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: the last run finished successfully, so its result is sent back
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
    }

    func test_runError_sendsNoFollowUp_andForwardsTheError() async throws {
        // Given: the run calls the client-side tool, then ends with RUN_ERROR
        let (agent, transport) = try await makeAgent(
            scripts: [
                [RunStartedEvent(threadId: "t1", runId: "r1")]
                    + toolCall("c1", "barChart", args: chartArgs)
                    + [RunErrorEvent(message: "Model unavailable")],
                run("r2", text("a2", "Done.")),
            ]
        )

        // When
        let events = try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: no follow-up; the caller still gets RUN_ERROR
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
        XCTAssertEqual(events.compactMap { ($0 as? RunErrorEvent)?.message }, ["Model unavailable"])

        // And the tool that did run is in the history with its result
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
    }

    func test_streamFailure_waitsForStartedToolAndRethrows() async throws {
        struct DelayedChart: ToolExecutor {
            let tool = Tool(name: "barChart", description: "", parameters: Data("{}".utf8))

            func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
                try await Task.sleep(nanoseconds: 100_000_000)
                return .success(content: "done")
            }
        }

        let registry = DefaultToolRegistry()
        try await registry.register(executor: DelayedChart())
        var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        config.toolRegistry = registry
        let transport = FailingTransport(
            events: [RunStartedEvent(threadId: "t1", runId: "r1")] + toolCall("c1", "barChart", args: chartArgs),
            error: StreamFailure(),
            beforeFailing: { _ in }
        )
        let agent = StatefulAgUiAgent(transport: transport, config: config)

        do {
            try await drain(agent.chat(message: "Chart", threadId: "t1"))
            XCTFail("Expected the original stream failure")
        } catch is StreamFailure {}

        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual((history.last as? ToolMessage)?.toolCallId, "c1")
        XCTAssertEqual((history.last as? ToolMessage)?.content, "done")
    }

    func test_streamError_recordsCompletedResults_andRethrows() async throws {
        // Given: the stream fails after the client-side tool has sent its result
        let registry = DefaultToolRegistry()
        try await registry.register(executor: RecordingChartTool())
        var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        config.toolRegistry = registry
        let box = AgentBox()
        let transport = FailingTransport(
            events: [RunStartedEvent(threadId: "t1", runId: "r1")] + toolCall("c1", "barChart", args: chartArgs),
            error: StreamFailure(),
            beforeFailing: { input in
                // Wait until the tool's result reached the collector.
                for _ in 0 ..< 1000 {
                    let count = await box.agent?.toolResultCollector?.resultCount(runId: input.runId) ?? 0
                    if count > 0 {
                        return
                    }
                    try? await Task.sleep(nanoseconds: 1_000_000)
                }
            }
        )
        let agent = StatefulAgUiAgent(transport: transport, config: config)
        await box.set(agent)

        // When
        var thrown: (any Error)?
        do {
            try await drain(agent.chat(message: "Chart", threadId: "t1"))
        } catch {
            thrown = error
        }

        // Then: the original error reaches the caller
        XCTAssertEqual(thrown as? StreamFailure, StreamFailure())

        // The call and its completed result are in the history
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual((history.last as? ToolMessage)?.toolCallId, "c1")

        // And nothing is left in the collector for that run
        let isEmpty = await agent.toolResultCollector?.isEmpty
        XCTAssertEqual(isEmpty, true)
    }

    func test_clearedThread_dropsTheOrphanedResult_andSendsNoFollowUp() async throws {
        // Given: the thread is cleared after the call is recorded, while the tool runs
        let registry = DefaultToolRegistry()
        let box = AgentBox()
        try await registry.register(executor: ClearingChartTool(box: box))
        var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        config.toolRegistry = registry
        let transport = ScriptedTransport([
            run("r1", toolCall("c1", "barChart", args: chartArgs) + text("a1", "Done.")),
            run("r2", text("a2", "More.")),
        ])
        let agent = StatefulAgUiAgent(transport: transport, config: config)
        await box.set(agent)

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: the result of a call that is no longer in the history is dropped
        let history = await agent.history(for: "t1")
        XCTAssertFalse(history.contains { $0.role == .tool })
        // And no follow-up run is sent for it
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
    }

    func test_followUpTrim_keepsAllNewResults() async throws {
        let first = toolCall("c1", "barChart", args: chartArgs, parent: "a1")
        let second = toolCall("c2", "barChart", args: chartArgs, parent: "a2")
        let cases = [
            (first + text("a2", "Done."), ["c1"]),
            (first + second, ["c1", "c2"]),
        ]
        for (events, expected) in cases {
            let (agent, transport) = try await makeAgent(
                scripts: [run("r1", events), run("r2", [])],
                configure: { $0.maxHistoryLength = 2 }
            )
            try await drain(agent.chat(message: "Chart", threadId: "t1"))

            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 2)
            let messages = try XCTUnwrap(inputs.last).messages
            let calls = messages.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
            XCTAssertEqual(calls.map(\.id).sorted(), expected)
            XCTAssertEqual(messages.compactMap { ($0 as? ToolMessage)?.toolCallId }.sorted(), expected)
        }
    }

    func test_maxHistoryLength_keepsCallsWithTheirResults_inEveryRequest() async throws {
        // Given: a limit of 2, a frontend call, an empty follow-up, then another message
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs)),
                run("r2", []),
                run("r3", text("a3", "Hi.")),
            ],
            configure: { $0.maxHistoryLength = 2 }
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))
        try await drain(agent.chat(message: "Next", threadId: "t1"))

        // Then: the follow-up respects the limit without splitting the exchange
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 3)
        XCTAssertEqual(inputs[1].messages.map(\.role), [.assistant, .tool])
        // And no request sends a result without its call
        for input in inputs {
            let callIds = Set(input.messages.flatMap { ($0 as? AssistantMessage)?.toolCalls?.map(\.id) ?? [] })
            for case let result as ToolMessage in input.messages {
                XCTAssertTrue(callIds.contains(result.toolCallId), "Result without its call in \(input.runId)")
            }
        }
    }

    func test_clearDuringToolLookup_discardsPreparedRequest() async throws {
        actor ClearingRegistry: ToolRegistry {
            let box: AgentBox
            let clearOn: Int
            let chart = RecordingChartTool()
            var lookups = 0

            init(box: AgentBox, clearOn: Int) {
                self.box = box
                self.clearOn = clearOn
            }

            func allTools() async -> [Tool] {
                lookups += 1
                if lookups == clearOn {
                    await box.agent?.clearHistory(threadId: "t1")
                }
                return [chart.tool]
            }

            func isToolRegistered(toolName: String) async -> Bool { toolName == chart.tool.name }
            func execute(context: ToolExecutionContext) async throws -> ToolExecutionResult {
                try await chart.execute(context: context)
            }

            func register(executor _: any ToolExecutor) async throws {}
            func unregister(toolName _: String) async -> Bool { false }
            func executor(for _: String) async -> (any ToolExecutor)? { nil }
            func stats(for _: String) async -> ToolExecutionStats? { nil }
            func getAllStats() async -> [String: ToolExecutionStats] { [:] }
            func clearStats() async {}
            func getAllExecutors() async -> [String: any ToolExecutor] { [:] }
        }

        for lookup in [1, 2] {
            let box = AgentBox()
            let registry = ClearingRegistry(box: box, clearOn: lookup)
            let (agent, transport) = try await makeAgent(
                scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs)), run("r2", [])],
                configure: { $0.toolRegistry = registry }
            )
            await box.set(agent)
            do {
                try await drain(agent.chat(message: "Chart", threadId: "t1"))
            } catch is CancellationError {}

            let inputs = await transport.inputs
            let history = await agent.history(for: "t1")
            XCTAssertEqual(inputs.count, lookup - 1, "Cleared during lookup \(lookup)")
            XCTAssertTrue(history.isEmpty)
        }
    }

    func test_clearWhileCallIsPending_recordsNothing_andSendsNoFollowUp() async throws {
        // Given: the thread is cleared while the call is still pending, with no text after it
        let registry = DefaultToolRegistry()
        let box = AgentBox()
        try await registry.register(executor: ClearOnReturnChartTool(box: box))
        var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        config.toolRegistry = registry
        let transport = ScriptedTransport([
            run("r1", toolCall("c1", "barChart", args: chartArgs)),
            run("r2", text("a2", "More.")),
        ])
        let agent = StatefulAgUiAgent(transport: transport, config: config)
        await box.set(agent)

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: the cleared thread stays empty and nothing is sent for it
        let history = await agent.history(for: "t1")
        XCTAssertTrue(history.isEmpty, "Expected an empty thread, got \(history.map(\.role))")
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
    }

    func test_streamErrorMidArguments_dropsTheIncompleteCall_keepsTheRest() async throws {
        // Given: text, a completed call c1, then c2 fails after one argument fragment
        let registry = DefaultToolRegistry()
        try await registry.register(executor: RecordingChartTool())
        var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        config.toolRegistry = registry
        let box = AgentBox()
        let transport = FailingTransport(
            events: [RunStartedEvent(threadId: "t1", runId: "r1")]
                + text("a1", "Working on it.")
                + toolCall("c1", "barChart", args: chartArgs)
                + [
                    ToolCallStartEvent(toolCallId: "c2", toolCallName: "barChart"),
                    ToolCallArgsEvent(toolCallId: "c2", delta: "{"),
                ],
            error: StreamFailure(),
            beforeFailing: { input in
                // Wait until c1's result reached the collector.
                for _ in 0 ..< 1000 {
                    let count = await box.agent?.toolResultCollector?.resultCount(runId: input.runId) ?? 0
                    if count > 0 {
                        return
                    }
                    try? await Task.sleep(nanoseconds: 1_000_000)
                }
            }
        )
        let agent = StatefulAgUiAgent(transport: transport, config: config)
        await box.set(agent)

        // When
        do {
            try await drain(agent.chat(message: "Charts", threadId: "t1"))
            XCTFail("Expected the stream error")
        } catch {
            XCTAssertEqual(error as? StreamFailure, StreamFailure())
        }

        // Then: the text, c1 and its result are kept; the incomplete c2 is not recorded
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .assistant, .tool])
        XCTAssertEqual((history[1] as? AssistantMessage)?.content, "Working on it.")
        let callIds = history.flatMap { ($0 as? AssistantMessage)?.toolCalls?.map(\.id) ?? [] }
        XCTAssertEqual(callIds, ["c1"])
        XCTAssertEqual((history.last as? ToolMessage)?.toolCallId, "c1")
    }

    func test_snapshotWithUnfinishedCall_keepsOnlyCompletedSiblingOnNextTurn() async throws {
        let snapshot = MessagesSnapshotEvent(messages: [
            AssistantMessage(id: "a1", content: "Working", toolCalls: [
                ToolCall(id: "c0", function: FunctionCall(name: "barChart", arguments: chartArgs)),
                ToolCall(id: "c1", function: FunctionCall(name: "barChart", arguments: "{")),
            ]),
        ])
        let events = toolCall("c0", "barChart", args: chartArgs, parent: "a1") + [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart", parentMessageId: "a1"),
            ToolCallArgsEvent(toolCallId: "c1", delta: "{"),
            snapshot,
        ]
        let failed: [any AGUIEvent] = [RunStartedEvent(threadId: "t1", runId: "r1")] + events
            + [RunErrorEvent(message: "Failed")]
        for script in [failed, run("r1", events)] {
            let tool = RecordingChartTool()
            let (agent, transport) = try await makeAgent(scripts: [script, run("r2", [])], tool: tool)
            do {
                let received = try await drain(agent.chat(message: "Chart", threadId: "t1"))
                XCTAssertTrue(received.last is RunErrorEvent)
            } catch is AGUIProtocolError {
                XCTAssertTrue(script.last is RunFinishedEvent)
            }

            let executed = await tool.receivedArguments
            XCTAssertEqual(executed, [chartArgs])
            try await drain(agent.chat(message: "Next", threadId: "t1"))
            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 2)
            let messages = try XCTUnwrap(inputs.last).messages
            let assistant = try XCTUnwrap(messages.first as? AssistantMessage)
            XCTAssertEqual(assistant.content, "Working")
            XCTAssertEqual(assistant.toolCalls?.map(\.id), ["c0"])
            let answers = messages.compactMap { $0 as? ToolMessage }
            XCTAssertEqual(answers.map(\.toolCallId), ["c0"])
            XCTAssertNil(answers.first?.error)
        }
    }

    func test_unfinishedCallAtRunFinished_rejectsStreamAndKeepsCompletedSibling() async throws {
        let events = toolCall("c0", "barChart", args: chartArgs) + [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart"),
            ToolCallArgsEvent(toolCallId: "c1", delta: "{"),
        ]
        let tool = RecordingChartTool()
        let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

        do {
            try await drain(agent.chat(message: "Charts", threadId: "t1"))
            XCTFail("Expected an open tool call to invalidate RUN_FINISHED")
        } catch is AGUIProtocolError {}

        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
        let executed = await tool.receivedArguments
        XCTAssertEqual(executed, [chartArgs])
        // Then: c0 and its result are recorded, c1 is not
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        let callIds = history.flatMap { ($0 as? AssistantMessage)?.toolCalls?.map(\.id) ?? [] }
        XCTAssertEqual(callIds, ["c0"])
    }

    func test_openTextAtRunFinished_rejectsStreamAndKeepsHistory() async throws {
        let open: [any AGUIEvent] = [
            TextMessageStartEvent(messageId: "a2"),
            TextMessageContentEvent(messageId: "a2", delta: "Hello"),
        ]
        let reopened = text("a2", "Hello") + [TextMessageStartEvent(messageId: "a2")]
        for unfinished in [open, reopened] {
            let tool = RecordingChartTool()
            let events = toolCall("c1", "barChart", args: chartArgs, parent: "a1") + unfinished
            let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

            do {
                try await drain(agent.chat(message: "Chart", threadId: "t1"))
                XCTFail("Expected an open text message to invalidate RUN_FINISHED")
            } catch is AGUIProtocolError {}

            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 1)
            let executed = await tool.receivedArguments
            XCTAssertEqual(executed, [chartArgs])
            let history = await agent.history(for: "t1")
            XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool, .assistant])
            XCTAssertEqual((history.last as? AssistantMessage)?.content, "Hello")
        }
    }

    // MARK: - Follow-up state

    private func json(_ data: Data) throws -> NSDictionary {
        try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? NSDictionary)
    }

    func test_followUpRun_sendsTheStateThisMessageUsed() async throws {
        // Given: a message sent with its own state, and a client-side tool call
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs)),
                run("r2", text("a2", "Done.")),
            ]
        )
        let explicitState = Data(#"{"mode":"explicit"}"#.utf8)

        // When
        try await drain(agent.sendMessage(
            message: "Chart", threadId: "t1", state: explicitState, includeSystemPrompt: false
        ))

        // Then: the follow-up carries the same state, not the agent-wide one
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        XCTAssertEqual(try json(inputs[1].state), ["mode": "explicit"])
    }

    func test_followUpRun_stateIncludesTheRunsStateDelta() async throws {
        // Given: the first run patches the state before calling the tool
        let delta = Data(#"[{"op":"add","path":"/step","value":1}]"#.utf8)
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", [StateDeltaEvent(delta: delta)] + toolCall("c1", "barChart", args: chartArgs)),
                run("r2", text("a2", "Done.")),
            ]
        )

        // When
        try await drain(agent.sendMessage(
            message: "Chart", threadId: "t1",
            state: Data(#"{"mode":"explicit"}"#.utf8), includeSystemPrompt: false
        ))

        // Then: the patch is applied to this message's state
        let inputs = await transport.inputs
        XCTAssertEqual(try json(inputs[1].state), ["mode": "explicit", "step": 1])
    }

    func test_followUpRun_stateIsTheRunsStateSnapshot() async throws {
        // Given: the first run replaces the state
        let snapshot = Data(#"{"mode":"server"}"#.utf8)
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", [StateSnapshotEvent(snapshot: snapshot)] + toolCall("c1", "barChart", args: chartArgs)),
                run("r2", text("a2", "Done.")),
            ]
        )

        // When
        try await drain(agent.sendMessage(
            message: "Chart", threadId: "t1",
            state: Data(#"{"mode":"explicit"}"#.utf8), includeSystemPrompt: false
        ))

        // Then
        let inputs = await transport.inputs
        XCTAssertEqual(try json(inputs[1].state), ["mode": "server"])
    }

    // MARK: - Follow-up state: JSON Patch copy budget

    /// `{"a":{}}`: 19 copies of `/a` into itself use 524,287 values of the copy budget and
    /// leave 524,289 values in the state; a 20th copy fits only in a new budget.
    private let copySeed = Data(#"{"a":{}}"#.utf8)
    private let valuesAfter19Copies = 524_289

    /// Copies of `/a` into itself, one per key: each doubles `/a`.
    private func selfCopies(keys: Range<Int>) -> StateDeltaEvent {
        let operations = keys.map { #"{"op":"copy","from":"/a","path":"/a/k\#($0)"}"# }
        return StateDeltaEvent(delta: Data("[\(operations.joined(separator: ","))]".utf8))
    }

    /// The number of JSON values in `data`, the root included.
    private func jsonValueCount(_ data: Data) throws -> Int {
        var count = 0
        var pending: [Any] = try [JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)]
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

    func test_followUpRun_stateSkipsADeltaWhoseCopiesPassTheBudget() async throws {
        // Given: the first run sends 21 copies of /a into itself (2^21 values), then a tool call
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", [selfCopies(keys: 0 ..< 21)] + toolCall("c1", "barChart", args: chartArgs)),
                run("r2", text("a2", "Done.")),
            ]
        )

        // When
        try await drain(agent.sendMessage(message: "Chart", threadId: "t1", state: copySeed, includeSystemPrompt: false))

        // Then: the follow-up carries the message's state without the delta
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        XCTAssertEqual(inputs[1].state, copySeed)
    }

    func test_followUpRuns_shareTheMessagesCopyBudget() async throws {
        // Given: the first run uses most of the budget, and its follow-up copies once more
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", [selfCopies(keys: 0 ..< 19)] + toolCall("c1", "barChart", args: chartArgs)),
                run("r2", [selfCopies(keys: 19 ..< 20)] + toolCall("c2", "barChart", args: chartArgs)),
                run("r3", text("a3", "Done.")),
            ]
        )

        // When
        try await drain(agent.sendMessage(message: "Chart", threadId: "t1", state: copySeed, includeSystemPrompt: false))

        // Then: the follow-up's copy did not fit in the message's budget, so it was skipped
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 3)
        XCTAssertEqual(try jsonValueCount(inputs[2].state), valuesAfter19Copies)
    }

    func test_followUpRuns_shareTheAgentStateCopyBudget() async throws {
        // Given: the agent-wide state takes the same deltas across the first run and its follow-up
        let (agent, transport) = try await makeAgent(
            scripts: [
                run(
                    "r1",
                    [StateSnapshotEvent(snapshot: copySeed), selfCopies(keys: 0 ..< 19)]
                        + toolCall("c1", "barChart", args: chartArgs)
                ),
                run("r2", [selfCopies(keys: 19 ..< 20)] + text("a2", "Done.")),
                run("r3", []),
            ]
        )
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // When: the next message is sent with the agent-wide state
        try await drain(agent.chat(message: "Again", threadId: "t1"))

        // Then: the follow-up's copy was skipped there too
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 3)
        XCTAssertEqual(try jsonValueCount(inputs[2].state), valuesAfter19Copies)
    }

    // MARK: - Parent message

    func test_toolCallWithParentMessageId_isAddedToThatRecordedMessage() async throws {
        // Given: text message a1 ends, then a client-side call names a1 as its parent
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", text("a1", "Here it is.") + toolCall("c1", "barChart", args: chartArgs, parent: "a1"))],
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: a1 holds its text and the call; the result follows it
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        let message = try XCTUnwrap(history[1] as? AssistantMessage)
        XCTAssertEqual(message.id, "a1")
        XCTAssertEqual(message.content, "Here it is.")
        XCTAssertEqual(message.toolCalls?.map(\.id), ["c1"])
        XCTAssertEqual((history[2] as? ToolMessage)?.toolCallId, "c1")
    }

    func test_toolCallWithNewParentMessageId_usesThatId() async throws {
        // Given: a call whose parent message has no text
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs, parent: "m1"))],
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: the call is recorded under the id the server gave
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual(history[1].id, "m1")
    }

    func test_reopenedCall_executesOnceWithCombinedArguments() async throws {
        let tool = RecordingChartTool()
        let events = toolCall("c1", "barChart", args: "{", parent: "a1")
            + toolCall("c1", "barChart", args: "}", parent: "a1")
        let (agent, transport) = try await makeAgent(
            scripts: [run("r1", events), run("r2", [])],
            tool: tool
        )

        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        let executed = await tool.receivedArguments
        XCTAssertEqual(executed, ["{}"])
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let messages = try XCTUnwrap(inputs.last).messages
        let calls = messages.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
        XCTAssertEqual(calls.map(\.function.arguments), ["{}"])
        XCTAssertEqual(messages.compactMap { ($0 as? ToolMessage)?.toolCallId }, ["c1"])
    }

    func test_callReopenedAfterText_updatesTheRecordedCall_andExecutesOnce() async throws {
        // Given: the call is recorded when text starts, then reopened with the rest of its arguments
        let tool = RecordingChartTool()
        let events = toolCall("c1", "barChart", args: "{", parent: "a1")
            + text("a2", "One moment.")
            + toolCall("c1", "barChart", args: "}", parent: "a1")
        let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: one execution, and one recorded call, both with the whole arguments
        let executed = await tool.receivedArguments
        XCTAssertEqual(executed, ["{}"])
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let messages = try XCTUnwrap(inputs.last).messages
        XCTAssertEqual(messages.map(\.role), [.user, .assistant, .tool, .assistant])
        let calls = messages.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
        XCTAssertEqual(calls.map(\.function.arguments), ["{}"])
    }

    func test_reopenedCallThatNeverCloses_isNeitherExecutedNorRecorded() async throws {
        // Given: the call is recorded when text starts, then reopened and cut off
        let tool = RecordingChartTool()
        let events = toolCall("c1", "barChart", args: "{", parent: "a1")
            + text("a2", "One moment.")
            + [ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart", parentMessageId: "a1")]
        let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

        do {
            try await drain(agent.chat(message: "Chart", threadId: "t1"))
            XCTFail("Expected an open, reopened call to invalidate RUN_FINISHED")
        } catch is AGUIProtocolError {}

        // Then: no unanswered call is left in the history
        let executed = await tool.receivedArguments
        XCTAssertEqual(executed, [])
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.id).dropFirst(), ["a2"])
    }

    func test_cancelAfterToolStarts_keepsResultWithoutFollowingUp() async throws {
        actor GatedChart: ToolExecutor {
            let tool = Tool(name: "barChart", description: "", parameters: Data("{}".utf8))
            let started = XCTestExpectation(description: "Tool started")
            private var gate: CheckedContinuation<Void, Never>?

            func execute(context _: ToolExecutionContext) async throws -> ToolExecutionResult {
                await withCheckedContinuation {
                    gate = $0
                    started.fulfill()
                }
                return .success(content: "done")
            }

            func release() {
                gate?.resume()
                gate = nil
            }
        }

        let chart = GatedChart()
        let registry = DefaultToolRegistry()
        try await registry.register(executor: chart)
        let (agent, transport) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs)), run("r2", [])],
            configure: { $0.toolRegistry = registry }
        )
        let stream = try await agent.chat(message: "Chart", threadId: "t1")
        let reader = Task { for try await _ in stream {} }
        await fulfillment(of: [chart.started], timeout: 2)
        reader.cancel()
        _ = await reader.result
        // Give cancellation a chance to drain the collector before the tool returns.
        // A fixed implementation can keep it open, so bound the wait.
        for _ in 0 ..< 50 {
            if await agent.toolResultCollector?.isEmpty == true { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        await chart.release()

        for _ in 0 ..< 100 {
            if await agent.history(for: "t1").last?.role == .tool { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let initial = await transport.inputs
        XCTAssertEqual(initial.count, 1)
        try await drain(agent.chat(message: "Next", threadId: "t1"))
        let inputs = await transport.inputs
        let messages = try XCTUnwrap(inputs.last).messages
        XCTAssertEqual(messages.map(\.role), [.user, .assistant, .tool, .user])
        XCTAssertEqual(messages.compactMap { ($0 as? ToolMessage)?.toolCallId }, ["c1"])
        XCTAssertEqual(messages.compactMap { ($0 as? ToolMessage)?.content }, ["done"])
    }

    func test_cancelBeforeTheRunCloses_leavesNoUnansweredCall() async throws {
        // Given: a closed call, already recorded, in a run that stays open
        let tool = RecordingChartTool()
        let registry = DefaultToolRegistry()
        try await registry.register(executor: tool)
        var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
        config.toolRegistry = registry
        let transport = FailingTransport(
            events: [RunStartedEvent(threadId: "t1", runId: "r1")]
                + toolCall("c1", "barChart", args: chartArgs) + text("a2", "One moment."),
            error: StreamFailure(),
            beforeFailing: { _ in try? await Task.sleep(nanoseconds: 60_000_000_000) }
        )
        let agent = StatefulAgUiAgent(transport: transport, config: config)
        func waitForHistory(_ isReached: ([any Message]) -> Bool) async throws -> [any Message] {
            for _ in 0 ..< 1000 {
                let history = await agent.history(for: "t1")
                if isReached(history) { return history }
                try await Task.sleep(nanoseconds: 1_000_000)
            }
            return await agent.history(for: "t1")
        }
        let stream = try await agent.chat(message: "Chart", threadId: "t1")
        let reading = Task { for try await _ in stream {} }
        let recorded = try await waitForHistory { $0.count == 3 }
        XCTAssertEqual(recorded.map(\.role), [.user, .assistant, .assistant])

        // When
        reading.cancel()

        // Then: the call never ran, so it doesn't stay in the history without an answer
        let history = try await waitForHistory { $0.count == 2 }
        XCTAssertEqual(history.map(\.id).dropFirst(), ["a2"])
        let executed = await tool.receivedArguments
        XCTAssertEqual(executed, [])
    }

    func test_streamFailureDuringCancel_keepsTheRunningToolsResult() async throws {
        let chart = HeldChartTool()
        let registry = DefaultToolRegistry()
        try await registry.register(executor: chart)
        let (agent, _) = try await makeAgent(scripts: [[]], configure: { $0.toolRegistry = registry })
        let events = run("r1", toolCall("c1", "barChart", args: chartArgs, parent: "a1"))
        await agent.toolResultCollector?.begin(runId: "r1")
        let toolRun = try await XCTUnwrap(agent.toolExecutionManager).processEventStream(
            AsyncStream { continuation in
                events.forEach { continuation.yield($0) }
                continuation.finish()
            },
            threadId: "t1", runId: "r1"
        )
        let running = Task { for try await _ in toolRun {} }
        let source = FailsWhenCancelled(events)
        let stream = try agent.runConversation(
            firstInput: RunAgentInput.builder().threadId("t1").runId("r1").build(),
            firstStream: AsyncThrowingStream { try await source.next() },
            threadId: "t1", generation: 0, state: Data("{}".utf8)
        )
        let reading = Task { for try await _ in stream {} }
        for _ in 0 ..< 2000 {
            if await source.isWaiting, await chart.isRunning { break }
            try await Task.sleep(nanoseconds: 1_000_000)
        }

        reading.cancel()
        for _ in 0 ..< 200 where await agent.toolResultCollector?.isEmpty == false {
            try await Task.sleep(nanoseconds: 1_000_000)
        }
        await chart.release()
        try await running.value
        for _ in 0 ..< 1000 where await agent.toolResultCollector?.isEmpty == false {
            try await Task.sleep(nanoseconds: 1_000_000)
        }

        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.assistant, .tool])
        XCTAssertEqual((history.last as? ToolMessage)?.content, "drawn")
    }

    func test_cancelWhileToolsRun_recordsEachResult_andDropsCallsThatNeverStarted() async throws {
        for clearsThread in [false, true] {
            let chart = HeldChartTool()
            let table = QuickTableTool()
            let registry = DefaultToolRegistry()
            try await registry.register(executor: chart)
            try await registry.register(executor: table)
            var config = try StatefulAgUiAgentConfig(baseURL: XCTUnwrap(URL(string: "https://placeholder.local")))
            config.toolRegistry = registry
            let transport = FailingTransport(
                events: run("r1", toolCall("c1", "barChart", args: chartArgs, parent: "a1")
                    + toolCall("c2", "table", args: "{}", parent: "a1"))
                    + [RunStartedEvent(threadId: "t1", runId: "r2")]
                    + toolCall("c3", "barChart", args: chartArgs, parent: "a3") + text("a4", "One moment."),
                error: StreamFailure(),
                beforeFailing: { _ in try? await Task.sleep(nanoseconds: 60_000_000_000) }
            )
            let agent = StatefulAgUiAgent(transport: transport, config: config)
            func waitForHistory(_ isReached: ([any Message]) -> Bool) async throws {
                for _ in 0 ..< 1000 {
                    if await isReached(agent.history(for: "t1")) { return }
                    try await Task.sleep(nanoseconds: 1_000_000)
                }
            }
            let stream = try await agent.chat(message: "Chart", threadId: "t1")
            let reading = Task { for try await _ in stream {} }
            try await waitForHistory { $0.last?.id == "a4" }

            reading.cancel()
            try await waitForHistory { $0.contains { $0.role == .tool } && !$0.contains { $0.id == "a3" } }

            let whileRunning = await agent.history(for: "t1")
            XCTAssertEqual(whileRunning.map(\.id).filter { $0.hasPrefix("a") }, ["a1", "a4"])
            XCTAssertEqual(whileRunning.compactMap { ($0 as? ToolMessage)?.toolCallId }, ["c2"])

            if clearsThread {
                await agent.clearHistory(threadId: "t1")
            }
            await chart.release()
            for _ in 0 ..< 1000 where await agent.toolResultCollector?.isEmpty == false {
                try await Task.sleep(nanoseconds: 1_000_000)
            }

            let results = await agent.history(for: "t1").compactMap { $0 as? ToolMessage }
            XCTAssertEqual(Set(results.map(\.content)), clearsThread ? [] : ["drawn", "listed"])
        }
    }

    func test_cancelBeforeAToolStarts_neverRunsIt() async throws {
        actor WaitingRegistry: ToolRegistry {
            let chart = RecordingChartTool()
            let lookupStarted = XCTestExpectation(description: "Lookup started")

            func isToolRegistered(toolName _: String) async -> Bool {
                lookupStarted.fulfill()
                while !Task.isCancelled {
                    await Task.yield()
                }
                return true
            }

            func execute(context: ToolExecutionContext) async throws -> ToolExecutionResult {
                try await chart.execute(context: context)
            }

            func allTools() async -> [Tool] { [chart.tool] }
            func register(executor _: any ToolExecutor) async throws {}
            func unregister(toolName _: String) async -> Bool { false }
            func executor(for _: String) async -> (any ToolExecutor)? { nil }
            func stats(for _: String) async -> ToolExecutionStats? { nil }
            func getAllStats() async -> [String: ToolExecutionStats] { [:] }
            func clearStats() async {}
            func getAllExecutors() async -> [String: any ToolExecutor] { [:] }
        }

        let registry = WaitingRegistry()
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs))],
            configure: { $0.toolRegistry = registry }
        )
        let stream = try await agent.chat(message: "Chart", threadId: "t1")
        let reading = Task { for try await _ in stream {} }
        await fulfillment(of: [registry.lookupStarted], timeout: 2)
        try await Task.sleep(nanoseconds: 20_000_000)

        reading.cancel()
        try await Task.sleep(nanoseconds: 100_000_000)

        let executed = await registry.chart.receivedArguments
        XCTAssertEqual(executed, [])
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user])
    }

    func test_interleavedCallsWithDifferentParents_keepTheirArguments() async throws {
        // Given: c1 (parent a1) and c2 (parent a2) both start before either gets its arguments
        let secondArgs = #"{"title":"Second"}"#
        let events: [any AGUIEvent] = [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart", parentMessageId: "a1"),
            ToolCallStartEvent(toolCallId: "c2", toolCallName: "barChart", parentMessageId: "a2"),
            ToolCallArgsEvent(toolCallId: "c1", delta: chartArgs),
            ToolCallArgsEvent(toolCallId: "c2", delta: secondArgs),
            ToolCallEndEvent(toolCallId: "c1"),
            ToolCallEndEvent(toolCallId: "c2"),
        ]
        let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", text("a3", "Done."))])

        // When
        try await drain(agent.chat(message: "Two charts", threadId: "t1"))

        // Then: the follow-up sends each call, with its full arguments, under its own parent
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let calls = Dictionary(uniqueKeysWithValues: inputs[1].messages.compactMap { message -> (String, ToolCall)? in
            guard let call = (message as? AssistantMessage)?.toolCalls?.first else { return nil }
            return (message.id, call)
        })
        XCTAssertEqual(calls["a1"]?.id, "c1")
        XCTAssertEqual(calls["a1"]?.function.arguments, chartArgs)
        XCTAssertEqual(calls["a2"]?.id, "c2")
        XCTAssertEqual(calls["a2"]?.function.arguments, secondArgs)
    }

    func test_callNamingAnotherParentWhileTextStreams_keepsBothTextAndParent() async throws {
        // Given: text a2 is streaming when a call names a1 as its parent
        let events: [any AGUIEvent] = [
            TextMessageStartEvent(messageId: "a2"),
            TextMessageContentEvent(messageId: "a2", delta: "Drawing"),
        ] + toolCall("c1", "barChart", args: chartArgs, parent: "a1") + [
            TextMessageContentEvent(messageId: "a2", delta: " now."),
            TextMessageEndEvent(messageId: "a2"),
        ]
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", events)],
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: a1 holds the call, a2 keeps its whole text
        let history = await agent.history(for: "t1")
        let byId = Dictionary(uniqueKeysWithValues: history.compactMap { $0 as? AssistantMessage }.map { ($0.id, $0) })
        XCTAssertEqual(byId["a1"]?.toolCalls?.map(\.id), ["c1"])
        XCTAssertEqual(byId["a2"]?.content, "Drawing now.")
        XCTAssertNil(byId["a2"]?.toolCalls)
    }

    // MARK: - Messages snapshot

    func test_messagesSnapshotWithThePendingCall_keepsOneCopy() async throws {
        // Given: the server's snapshot already holds the client-side call
        let call = ToolCall(id: "c1", function: FunctionCall(name: "barChart", arguments: chartArgs))
        let snapshot = MessagesSnapshotEvent(messages: [
            UserMessage(id: "u1", content: "Chart"),
            AssistantMessage(id: "a1", toolCalls: [call]),
        ])
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs) + [snapshot])],
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: the snapshot's copy of the call, then its result
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual(history[1].id, "a1")
        XCTAssertEqual((history[2] as? ToolMessage)?.toolCallId, "c1")
    }

    func test_messagesSnapshotWithTheCallsResult_keepsOneResult_andSendsNoFollowUp() async throws {
        // Given: the snapshot holds the client-side call and already answers it
        let call = ToolCall(id: "c1", function: FunctionCall(name: "barChart", arguments: chartArgs))
        let snapshot = MessagesSnapshotEvent(messages: [
            UserMessage(id: "u1", content: "Chart"),
            AssistantMessage(id: "a1", toolCalls: [call]),
            ToolMessage(id: "m1", content: "server", toolCallId: "c1"),
        ])
        let tool = RecordingChartTool()
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs) + [snapshot]),
                run("r2", text("a2", "Done.")),
            ],
            tool: tool
        )

        try await drain(agent.chat(message: "Chart", threadId: "t1"))
        let executed = await tool.receivedArguments
        XCTAssertTrue(executed.isEmpty)

        // Then: only the snapshot's answer, and nothing left to send back
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual((history.last as? ToolMessage)?.content, "server")
        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 1)
    }

    func test_messagesSnapshotDuringArguments_updatesTheSnapshotsCall() async throws {
        // Given: a snapshot holds c1 while its arguments are still streaming
        let partial = #"{"title":"#
        let snapshot = MessagesSnapshotEvent(messages: [
            UserMessage(id: "u1", content: "Chart"),
            AssistantMessage(id: "a1", toolCalls: [
                ToolCall(id: "c1", function: FunctionCall(name: "barChart", arguments: partial)),
            ]),
        ])
        let events: [any AGUIEvent] = [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart"),
            ToolCallArgsEvent(toolCallId: "c1", delta: partial),
            snapshot,
            ToolCallArgsEvent(toolCallId: "c1", delta: #""Tasks by status"}"#),
            ToolCallEndEvent(toolCallId: "c1"),
        ]
        let tool = RecordingChartTool()
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", events)],
            tool: tool,
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        // Then: one entry for c1, the snapshot's, with the arguments the tool ran with
        let executed = await tool.receivedArguments
        XCTAssertEqual(executed, [chartArgs])
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool])
        XCTAssertEqual(history[1].id, "a1")
        XCTAssertEqual((history[1] as? AssistantMessage)?.toolCalls?.first?.function.arguments, chartArgs)
    }

    func test_reopenedText_appendsToTheRecordedMessage() async throws {
        let events = text("a1", "Hello") + text("a1", " world")
        let (agent, _) = try await makeAgent(scripts: [run("r1", events)])

        try await drain(agent.chat(message: "Hi", threadId: "t1"))

        let replies = await agent.history(for: "t1").compactMap { $0 as? AssistantMessage }
        XCTAssertEqual(replies.map(\.id), ["a1"])
        XCTAssertEqual(replies.map(\.content), ["Hello world"])
    }

    func test_snapshotChangingToolName_doesNotRunTheOriginalTool() async throws {
        let snapshot = MessagesSnapshotEvent(messages: [
            AssistantMessage(id: "a1", toolCalls: [
                ToolCall(id: "c1", function: FunctionCall(name: "backendLookup", arguments: chartArgs)),
            ]),
        ])
        let closed = toolCall("c1", "barChart", args: "{}", parent: "a1") + [snapshot]
        let streaming: [any AGUIEvent] = [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart", parentMessageId: "a1"),
            ToolCallArgsEvent(toolCallId: "c1", delta: "{"),
            snapshot,
            ToolCallEndEvent(toolCallId: "c1"),
        ]
        for events in [closed, streaming] {
            let tool = RecordingChartTool()
            let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

            try await drain(agent.chat(message: "Chart", threadId: "t1"))

            let executed = await tool.receivedArguments
            let inputs = await transport.inputs
            let history = await agent.history(for: "t1")
            XCTAssertTrue(executed.isEmpty)
            XCTAssertEqual(inputs.count, 1)
            let calls = history.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
            XCTAssertEqual(calls.map(\.function.name), ["backendLookup"])
            XCTAssertTrue(history.compactMap { $0 as? ToolMessage }.isEmpty)
        }
    }

    func test_snapshotCorrectingArguments_runsTheToolWithThem() async throws {
        func snapshot(_ arguments: String) -> MessagesSnapshotEvent {
            MessagesSnapshotEvent(messages: [
                UserMessage(id: "u1", content: "Chart"),
                AssistantMessage(id: "a1", toolCalls: [
                    ToolCall(id: "c1", function: FunctionCall(name: "barChart", arguments: arguments)),
                ]),
            ])
        }
        let closed = toolCall("c1", "barChart", args: #"{"title":"Draft"}"#, parent: "a1") + [snapshot(chartArgs)]
        let streaming: [any AGUIEvent] = [
            ToolCallStartEvent(toolCallId: "c1", toolCallName: "barChart", parentMessageId: "a1"),
            ToolCallArgsEvent(toolCallId: "c1", delta: #"{"name":"#),
            snapshot(#"{"title":"#),
            ToolCallArgsEvent(toolCallId: "c1", delta: #""Tasks by status"}"#),
            ToolCallEndEvent(toolCallId: "c1"),
        ]
        for events in [closed, streaming] {
            let tool = RecordingChartTool()
            let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

            try await drain(agent.chat(message: "Chart", threadId: "t1"))

            let executed = await tool.receivedArguments
            XCTAssertEqual(executed, [chartArgs])
            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 2)
            let calls = try XCTUnwrap(inputs.last).messages.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
            XCTAssertEqual(calls.map(\.function.arguments), [chartArgs])
        }
    }

    func test_textAfterAMessagesSnapshot_isKept() async throws {
        // Given: a1 streams "Hello", a snapshot records that prefix, then " world" arrives
        let events: [any AGUIEvent] = [
            TextMessageStartEvent(messageId: "a1"),
            TextMessageContentEvent(messageId: "a1", delta: "Hello"),
            MessagesSnapshotEvent(messages: [
                UserMessage(id: "u1", content: "Hi"),
                AssistantMessage(id: "a1", content: "Hello"),
            ]),
            TextMessageContentEvent(messageId: "a1", delta: " world"),
            TextMessageEndEvent(messageId: "a1"),
        ]
        let (agent, _) = try await makeAgent(scripts: [run("r1", events)])

        // When
        try await drain(agent.chat(message: "Hi", threadId: "t1"))

        // Then: one a1, with the whole text
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.id), ["u1", "a1"])
        XCTAssertEqual((history[1] as? AssistantMessage)?.content, "Hello world")
    }

    func test_snapshotRestatingOpenText_replacesTheDraftPrefix() async throws {
        let events: [any AGUIEvent] = [
            TextMessageStartEvent(messageId: "a1"),
            TextMessageContentEvent(messageId: "a1", delta: "Hello"),
            MessagesSnapshotEvent(messages: [AssistantMessage(id: "a1", content: "Corrected")]),
            TextMessageContentEvent(messageId: "a1", delta: " world"),
            TextMessageEndEvent(messageId: "a1"),
        ]
        let (agent, _) = try await makeAgent(scripts: [run("r1", events)])

        try await drain(agent.chat(message: "Hi", threadId: "t1"))

        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.id), ["a1"])
        XCTAssertEqual((history.first as? AssistantMessage)?.content, "Corrected world")
    }

    func test_snapshotOmittingClosedCall_dropsItWithoutExecutionOrFollowUp() async throws {
        let snapshot = MessagesSnapshotEvent(messages: [UserMessage(id: "u1", content: "Chart")])
        let events = toolCall("c1", "barChart", args: chartArgs, parent: "a1") + [snapshot]
        let tool = RecordingChartTool()
        let (agent, transport) = try await makeAgent(scripts: [run("r1", events), run("r2", [])], tool: tool)

        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        let executed = await tool.receivedArguments
        let inputs = await transport.inputs
        let history = await agent.history(for: "t1")
        XCTAssertTrue(executed.isEmpty)
        XCTAssertEqual(inputs.count, 1)
        XCTAssertEqual(history.map(\.id), ["u1"])
    }

    // MARK: - (c) History with text after a client-side tool call

    func test_toolCallFollowedByText_keepsCallAndPutsResultRightAfterIt() async throws {
        // Given: one run with a client-side tool call and then text
        let (agent, _) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs) + text("a1", "Done."))],
            configure: { $0.toolResultMode = .recordOnly }
        )

        // When
        try await drain(agent.chat(message: "Chart please", threadId: "t1"))

        // Then: the call isn't overwritten by the text message, and its result follows it
        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool, .assistant])
        XCTAssertEqual((history[1] as? AssistantMessage)?.toolCalls?.first?.id, "c1")
        XCTAssertEqual((history[2] as? ToolMessage)?.toolCallId, "c1")
        XCTAssertEqual((history[3] as? AssistantMessage)?.content, "Done.")
    }

    // MARK: - Events after a run closed

    func test_afterARunClosed_onlyRunStartedOrALateRunErrorIsAccepted() async throws {
        let started = RunStartedEvent(threadId: "t1", runId: "r1")
        let finished = RunFinishedEvent(threadId: "t1", runId: "r1")
        let failed = RunErrorEvent(message: "Failed")
        let late = text("late", "Late.")
        let cases: [(name: String, events: [any AGUIEvent], isRejected: Bool, requests: Int)] = [
            ("RUN_FINISHED after RUN_ERROR", [failed, finished], true, 1),
            ("RUN_ERROR after RUN_ERROR", [failed, failed], true, 1),
            ("text after RUN_ERROR", [failed] + late, true, 1),
            ("text after RUN_FINISHED", [finished] + late, true, 1),
            ("RUN_FINISHED twice", [finished, finished], true, 1),
            ("RUN_ERROR after RUN_FINISHED", [finished, failed], false, 1),
            ("RUN_STARTED after RUN_ERROR", [failed, started, finished], false, 2),
            ("RUN_STARTED after RUN_FINISHED", [finished, started, finished], false, 2),
        ]
        for (name, events, isRejected, requests) in cases {
            let tool = RecordingChartTool()
            let (agent, transport) = try await makeAgent(
                scripts: [[started] + toolCall("c1", "barChart", args: chartArgs) + events, run("r2", [])],
                tool: tool
            )

            var thrown: (any Error)?
            var received: [any AGUIEvent] = []
            do {
                for try await event in try await agent.chat(message: "Chart", threadId: "t1") {
                    received.append(event)
                }
            } catch {
                thrown = error
            }

            XCTAssertEqual(thrown is AGUIProtocolError, isRejected, name)
            XCTAssertFalse(received.contains { $0 is TextMessageStartEvent }, name)
            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, requests, name)
            let history = await agent.history(for: "t1")
            XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool], name)
            let executed = await tool.receivedArguments
            XCTAssertEqual(executed, [chartArgs], name)
        }
    }

    // MARK: - Calls the server answered

    func test_registeredCallTheServerAnswered_isNotExecuted_andKeepsOneResult() async throws {
        let answer = ToolCallResultEvent(messageId: "m1", toolCallId: "c1", content: "server")
        for between in [[], text("a2", "Working.")] {
            let tool = RecordingChartTool()
            let (agent, transport) = try await makeAgent(
                scripts: [
                    run("r1", toolCall("c1", "barChart", args: chartArgs) + between + [answer]),
                    run("r2", text("a3", "Done.")),
                ],
                tool: tool
            )

            try await drain(agent.chat(message: "Chart", threadId: "t1"))

            let executed = await tool.receivedArguments
            XCTAssertEqual(executed, [])
            let results = await agent.history(for: "t1").compactMap { $0 as? ToolMessage }
            XCTAssertEqual(results.map(\.content), ["server"])
            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 1)
        }
    }

    // MARK: - Failed and unanswered calls

    func test_failedTool_isSentBackWithItsError() async throws {
        let (agent, transport) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs)), run("r2", [])],
            tool: RecordingChartTool(result: .failure(message: "No data"))
        )

        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let result = try XCTUnwrap(inputs.last?.messages.last as? ToolMessage)
        XCTAssertEqual(result.toolCallId, "c1")
        XCTAssertEqual(result.content, "No data")
        XCTAssertEqual(result.error, "No data")
    }

    func test_nextMessage_answersACallWithNoLocalTool_withAnError() async throws {
        for hasRegistry in [true, false] {
            let (agent, transport) = try await makeAgent(
                scripts: [
                    run("r1", toolCall("s1", "lookup", args: "{}", parent: "a1") + text("a2", "Hm.")),
                    run("r2", []),
                ],
                configure: { if !hasRegistry { $0.toolRegistry = nil } }
            )

            try await drain(agent.chat(message: "Look", threadId: "t1"))
            try await drain(agent.chat(message: "Next", threadId: "t1"))
            try await drain(agent.chat(message: "Again", threadId: "t1"))

            let inputs = await transport.inputs
            XCTAssertEqual(inputs.count, 3)
            let messages = inputs[1].messages
            XCTAssertEqual(messages.map(\.role), [.user, .assistant, .tool, .assistant, .user])
            let result = try XCTUnwrap(messages[2] as? ToolMessage)
            XCTAssertEqual(result.toolCallId, "s1")
            XCTAssertFalse(try XCTUnwrap(result.error).isEmpty)
            XCTAssertEqual(inputs[2].messages.compactMap { ($0 as? ToolMessage)?.id }, [result.id])
            let history = await agent.history(for: "t1")
            XCTAssertEqual(history.compactMap { $0 as? ToolMessage }, [result])
        }
    }

    func test_followUpRun_answersACallWithNoLocalTool_withAnError() async throws {
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs, parent: "a1")
                    + toolCall("s1", "lookup", args: "{}", parent: "a1")),
                run("r2", []),
            ],
            configure: { $0.maxHistoryLength = 2 }
        )

        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let results = try XCTUnwrap(inputs.last).messages.compactMap { $0 as? ToolMessage }
        XCTAssertEqual(results.map(\.toolCallId), ["c1", "s1"])
        XCTAssertNil(results.first?.error)
        XCTAssertNotNil(results.last?.error)
    }

    func test_messageSentWhileAToolRuns_answersItsCall_andTheResultReplacesThatAnswer() async throws {
        let tool = HeldChartTool()
        let registry = DefaultToolRegistry()
        try await registry.register(executor: tool)
        let (agent, transport) = try await makeAgent(
            scripts: [
                run("r1", toolCall("c1", "barChart", args: chartArgs, parent: "a1") + text("a2", "Drawing.")),
                run("r2", []),
            ],
            configure: {
                $0.toolRegistry = registry
                $0.toolResultMode = .recordOnly
            }
        )
        let first = try await agent.chat(message: "Chart", threadId: "t1")
        let reading = Task { for try await _ in first {} }
        for _ in 0 ..< 1000 where await agent.history(for: "t1").count < 3 {
            try await Task.sleep(nanoseconds: 1_000_000)
        }

        try await drain(agent.chat(message: "Next", threadId: "t1"))

        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let pending = inputs[1].messages.compactMap { $0 as? ToolMessage }
        XCTAssertEqual(pending.map(\.toolCallId), ["c1"])
        XCTAssertNotNil(pending.first?.error)

        await tool.release()
        try await reading.value

        let history = await agent.history(for: "t1")
        XCTAssertEqual(history.map(\.role), [.user, .assistant, .tool, .assistant, .user])
        XCTAssertEqual((history[2] as? ToolMessage)?.content, "drawn")
        XCTAssertNil((history[2] as? ToolMessage)?.error)
    }

    // MARK: - Encrypted values

    func test_snapshotsEncryptedCallValue_isKeptAndSentBack() async throws {
        let call = ToolCall(
            id: "c1", function: FunctionCall(name: "barChart", arguments: chartArgs), encryptedValue: "sealed"
        )
        let snapshot = MessagesSnapshotEvent(messages: [
            UserMessage(id: "u1", content: "Chart"),
            AssistantMessage(id: "a1", toolCalls: [call]),
        ])
        let (agent, transport) = try await makeAgent(
            scripts: [run("r1", toolCall("c1", "barChart", args: chartArgs) + [snapshot]), run("r2", [])]
        )

        try await drain(agent.chat(message: "Chart", threadId: "t1"))

        let inputs = await transport.inputs
        XCTAssertEqual(inputs.count, 2)
        let calls = try XCTUnwrap(inputs.last).messages.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
        XCTAssertEqual(calls, [call])
    }
}
