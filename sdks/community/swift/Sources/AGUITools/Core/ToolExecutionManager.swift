// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
import Foundation

/// Intercepts tool call events from an event stream, executes the corresponding tools,
/// and sends results back to the agent via a response handler.
///
/// `ToolExecutionManager` acts as middleware in the event pipeline:
/// - All events from the upstream source are forwarded unchanged.
/// - Tool call events (`ToolCallStartEvent`, `ToolCallArgsEvent`, `ToolCallEndEvent`) are
///   intercepted and used to drive tool execution — but only for tools registered in the
///   ``ToolRegistry``. Calls to any other tool are the agent's own (server-side) tools and
///   are left alone: they are forwarded like every other event and never executed here.
/// - A call runs once, when its run closes (`RUN_FINISHED`, `RUN_ERROR` or the end of the
///   stream): until then a new `TOOL_CALL_START` can reopen it and add arguments.
/// - Execution lifecycle notifications are published via `executionEvents`.
///
/// ## Usage
///
/// ```swift
/// let manager = ToolExecutionManager(
///     toolRegistry: registry,
///     responseHandler: myHandler
/// )
///
/// let processedStream = manager.processEventStream(
///     rawStream,
///     threadId: "thread_123",
///     runId: "run_456"
/// )
///
/// for try await event in processedStream {
///     // Handle events as usual — tool calls are executed automatically
/// }
/// ```
///
/// - SeeAlso: ``ToolRegistry``, ``ToolResponseHandler``, ``ToolExecutionEvent``
public actor ToolExecutionManager {

    private let toolRegistry: any ToolRegistry
    private let responseHandler: any ToolResponseHandler
    /// Configuration template used to mint one `ToolErrorHandler` per tool name.
    private let errorHandlerConfig: ToolErrorConfig
    /// Per-tool error handlers, keyed by tool name.
    /// Each tool gets its own circuit breaker so one tool's failures don't block others.
    private var errorHandlers: [String: ToolErrorHandler] = [:]
    /// Calls being received, in start order, keyed by the stream that started them, so two
    /// streams (for example two threads) that reuse a tool call ID don't mix.
    private var toolCallBuffer: [UUID: [ToolCallBuilder]] = [:]
    /// Executions in progress, each under its own ID, so one that ends removes only itself.
    private var activeExecutions: [UUID: ActiveExecution] = [:]

    // Continuation for the execution events stream
    private var eventsContinuation: AsyncStream<ToolExecutionEvent>.Continuation?

    /// Stream of tool execution lifecycle events.
    ///
    /// Subscribe to this stream to receive notifications when tool calls are
    /// started, executing, completed, or failed.
    public let executionEvents: AsyncStream<ToolExecutionEvent>

    /// Creates a new `ToolExecutionManager`.
    ///
    /// - Parameters:
    ///   - toolRegistry: The registry used to look up and execute tools.
    ///   - responseHandler: The handler used to send tool results back to the agent.
    ///   - errorHandlerConfig: Configuration template used to create one `ToolErrorHandler`
    ///     per tool name, giving each tool an independent retry counter and circuit breaker.
    ///     Defaults to sensible values (3 retries, exponential jitter, circuit opens after
    ///     5 consecutive failures).
    public init(
        toolRegistry: any ToolRegistry,
        responseHandler: any ToolResponseHandler,
        errorHandlerConfig: ToolErrorConfig = ToolErrorConfig()
    ) {
        self.toolRegistry = toolRegistry
        self.responseHandler = responseHandler
        self.errorHandlerConfig = errorHandlerConfig
        var cont: AsyncStream<ToolExecutionEvent>.Continuation!
        self.executionEvents = AsyncStream { cont = $0 }
        self.eventsContinuation = cont
    }

    /// Returns the per-tool error handler for `toolName`, creating one on first access.
    private func errorHandler(for toolName: String) -> ToolErrorHandler {
        if let existing = errorHandlers[toolName] { return existing }
        let handler = ToolErrorHandler(config: errorHandlerConfig)
        errorHandlers[toolName] = handler
        return handler
    }

    deinit {
        eventsContinuation?.finish()
    }

    /// Wraps an event stream, executing any tool calls found within it.
    ///
    /// All events are passed through unchanged. Tool execution happens as a side
    /// effect of consuming the returned stream. The manager awaits any in-flight
    /// tool executions before the stream terminates, also when `events` throws: the
    /// original error is then rethrown once they are done.
    ///
    /// - Parameters:
    ///   - events: The upstream event sequence to process.
    ///   - threadId: The conversation thread ID to pass to tool executors and the response handler.
    ///   - runId: The run ID to pass to tool executors and the response handler.
    /// - Returns: An `AsyncThrowingStream` that forwards all upstream events unchanged.
    public func processEventStream<S: AsyncSequence>(
        _ events: S,
        threadId: String?,
        runId: String?
    ) -> AsyncThrowingStream<any AGUIEvent, Error> where S.Element == any AGUIEvent {
        let streamId = UUID()
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await event in events {
                        continuation.yield(event)
                        await self.handleEvent(event, streamId: streamId, threadId: threadId, runId: runId)
                    }
                    await self.settleCalls(of: streamId, threadId: threadId, runId: runId)
                    continuation.finish()
                } catch {
                    await self.settleCalls(of: streamId, threadId: threadId, runId: runId)
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Cancels all active tool execution tasks.
    public func cancelAllExecutions() {
        activeExecutions.values.forEach { $0.task.cancel() }
        activeExecutions.removeAll()
        // Closed calls waiting for their run to close are not started either.
        toolCallBuffer = toolCallBuffer.mapValues { $0.filter { !$0.isClosed } }
    }

    /// Returns the count of currently executing tool calls.
    public func activeExecutionCount() -> Int {
        activeExecutions.count
    }

    /// Returns true if a specific tool call is still executing.
    public func isExecuting(toolCallId: String) -> Bool {
        activeExecutions.values.contains { $0.toolCallId == toolCallId }
    }

    package func executingCallIds(runId: String) -> Set<String> {
        Set(activeExecutions.values.filter { $0.runId == runId }.map(\.toolCallId))
    }

    package func waitForExecution(toolCallId: String, runId: String) async {
        for execution in activeExecutions.values where execution.runId == runId && execution.toolCallId == toolCallId {
            await execution.task.value
        }
    }

    // MARK: - Private helpers

    private func handleEvent(_ event: any AGUIEvent, streamId: UUID, threadId: String?, runId: String?) async {
        switch event {
        case let e as ToolCallStartEvent:
            // Only calls to tools this client registered are client-side (frontend) tools.
            // Any other name belongs to a tool the agent runs itself (a backend tool, whose
            // result arrives as TOOL_CALL_RESULT): ignore it entirely — no buffering, no
            // execution, no lifecycle event and no response sent back to the agent.
            // Its ARGS/END events are then ignored too, because nothing is buffered for its id.
            // A start for a call this run already made reopens it: its arguments continue.
            if updateCall(e.toolCallId, of: streamId, { $0.isClosed = false }) {
                return
            }
            guard await toolRegistry.isToolRegistered(toolName: e.toolCallName) else { return }
            toolCallBuffer[streamId, default: []].append(ToolCallBuilder(id: e.toolCallId, name: e.toolCallName))
            eventsContinuation?.yield(.started(toolCallId: e.toolCallId, toolName: e.toolCallName))

        case let e as ToolCallArgsEvent:
            updateCall(e.toolCallId, of: streamId) { $0.appendArguments(e.delta) }

        case let e as ToolCallEndEvent:
            updateCall(e.toolCallId, of: streamId) { $0.isClosed = true }

        case let e as ToolCallResultEvent:
            updateCall(e.toolCallId, of: streamId) { $0.isAnswered = true }

        case let e as MessagesSnapshotEvent:
            reconcileCalls(of: streamId, with: e.messages)

        case is RunStartedEvent, is RunFinishedEvent, is RunErrorEvent:
            // The run closed (or a new one starts): its calls can't be reopened any more. The
            // executions are awaited in processEventStream after the loop.
            startClosedCalls(of: streamId, threadId: threadId, runId: runId)

        default:
            break
        }
    }

    private func executeToolCall(_ toolCall: ToolCall, executionId: UUID, threadId: String?, runId: String?) async {
        let toolCallId = toolCall.id
        let toolName = toolCall.function.name

        defer { activeExecutions.removeValue(forKey: executionId) }

        eventsContinuation?.yield(.executing(toolCallId: toolCallId, toolName: toolName))

        let handler = errorHandler(for: toolName)
        let context = ToolExecutionContext(toolCall: toolCall, threadId: threadId, runId: runId)
        var attempt = 0

        while true {
            do {
                let result = try await toolRegistry.execute(context: context)
                await handler.recordSuccess()

                let toolMessage = ToolMessage(
                    id: "msg_\(UUID().uuidString)",
                    content: result.responseContent,
                    toolCallId: toolCallId,
                    error: result.success ? nil : (result.message ?? result.responseContent)
                )
                // Issue 26: surface delivery failures instead of silently discarding them.
                do {
                    try await responseHandler.sendToolResponse(toolMessage, threadId: threadId, runId: runId)
                    eventsContinuation?.yield(.succeeded(toolCallId: toolCallId, toolName: toolName, result: result))
                } catch {
                    eventsContinuation?.yield(.failed(
                        toolCallId: toolCallId,
                        toolName: toolName,
                        error: "Response delivery failed: \(error.localizedDescription)"
                    ))
                }
                return

            } catch {
                let decision = await handler.handleError(error: error, context: context, attempt: attempt)
                switch decision {
                case .retry(let delayNs):
                    if delayNs > 0 {
                        try? await Task.sleep(nanoseconds: delayNs)
                    }
                    attempt += 1

                case .fail(let message):
                    let errorMessage = ToolMessage(
                        id: "msg_\(UUID().uuidString)",
                        content: "Error: \(message)",
                        toolCallId: toolCallId,
                        error: message
                    )
                    do {
                        try await responseHandler.sendToolResponse(errorMessage, threadId: threadId, runId: runId)
                        eventsContinuation?.yield(.failed(toolCallId: toolCallId, toolName: toolName, error: message))
                    } catch {
                        eventsContinuation?.yield(.failed(
                            toolCallId: toolCallId,
                            toolName: toolName,
                            error: "\(message); response delivery failed: \(error.localizedDescription)"
                        ))
                    }
                    return

                case .circuitOpen:
                    let circuitError = "Circuit breaker open"
                    let unavailable = "Tool '\(toolName)' is temporarily unavailable"
                    let errorMessage = ToolMessage(
                        id: "msg_\(UUID().uuidString)",
                        content: "Error: \(unavailable)",
                        toolCallId: toolCallId,
                        error: unavailable
                    )
                    do {
                        try await responseHandler.sendToolResponse(errorMessage, threadId: threadId, runId: runId)
                        eventsContinuation?.yield(.failed(toolCallId: toolCallId, toolName: toolName, error: circuitError))
                    } catch {
                        eventsContinuation?.yield(.failed(
                            toolCallId: toolCallId,
                            toolName: toolName,
                            error: "\(circuitError); response delivery failed: \(error.localizedDescription)"
                        ))
                    }
                    return
                }
            }
        }
    }

    /// Changes a call `streamId` is receiving. Returns `false` when it has no such call.
    @discardableResult
    private func updateCall(
        _ toolCallId: String, of streamId: UUID, _ change: (inout ToolCallBuilder) -> Void
    ) -> Bool {
        guard var calls = toolCallBuffer[streamId],
              let index = calls.firstIndex(where: { $0.id == toolCallId })
        else { return false }
        change(&calls[index])
        toolCallBuffer[streamId] = calls
        return true
    }

    private func reconcileCalls(of streamId: UUID, with messages: [any Message]) {
        guard var calls = toolCallBuffer[streamId] else { return }
        let restated = messages.flatMap { ($0 as? AssistantMessage)?.toolCalls ?? [] }
        let functions = Dictionary(restated.map { ($0.id, $0.function) }, uniquingKeysWith: { $1 })
        let answeredIds = Set(messages.compactMap { ($0 as? ToolMessage)?.toolCallId })
        calls.removeAll { call in
            guard let function = functions[call.id] else { return call.isClosed }
            return function.name != call.name
        }
        for index in calls.indices {
            let id = calls[index].id
            calls[index].arguments = functions[id]?.arguments ?? calls[index].arguments
            calls[index].isAnswered = calls[index].isAnswered || answeredIds.contains(id)
        }
        toolCallBuffer[streamId] = calls
    }

    /// Starts the stream's closed calls, once each. A call left open is discarded: its
    /// arguments were cut off. So is a call the server answered. A cancelled stream starts nothing.
    private func startClosedCalls(of streamId: UUID, threadId: String?, runId: String?) {
        let calls = toolCallBuffer.removeValue(forKey: streamId) ?? []
        guard !Task.isCancelled else { return }
        for builder in calls where builder.isClosed && !builder.isAnswered {
            let executionId = UUID()
            let task = Task {
                await self.executeToolCall(
                    builder.build(), executionId: executionId, threadId: threadId, runId: runId
                )
            }
            activeExecutions[executionId] = ActiveExecution(
                streamId: streamId, runId: runId, toolCallId: builder.id, task: task
            )
        }
    }

    /// Runs what a stream that ended or failed left to run, and waits for it, so every started
    /// tool has delivered its result. A cancelled stream starts nothing and doesn't wait.
    private func settleCalls(of streamId: UUID, threadId: String?, runId: String?) async {
        guard !Task.isCancelled else {
            toolCallBuffer.removeValue(forKey: streamId)
            return
        }
        startClosedCalls(of: streamId, threadId: threadId, runId: runId)
        for execution in activeExecutions.values.filter({ $0.streamId == streamId }) {
            await execution.task.value
        }
    }
}

/// A tool execution in progress, and the stream, run and call it belongs to.
private struct ActiveExecution {
    let streamId: UUID
    let runId: String?
    let toolCallId: String
    let task: Task<Void, Never>
}

// MARK: - ToolCallBuilder

/// Builds a `ToolCall` from streaming events by accumulating argument deltas.
///
/// Value type: all mutation happens inside the `ToolExecutionManager` actor.
private struct ToolCallBuilder {
    let id: String
    let name: String
    var arguments: String = ""
    /// Whether `TOOL_CALL_END` arrived, and no later start reopened the call.
    var isClosed = false
    var isAnswered = false

    init(id: String, name: String) {
        self.id = id
        self.name = name
    }

    mutating func appendArguments(_ delta: String) {
        guard !isClosed else { return }
        arguments += delta
    }

    func build() -> ToolCall {
        ToolCall(id: id, function: FunctionCall(name: name, arguments: arguments))
    }
}
