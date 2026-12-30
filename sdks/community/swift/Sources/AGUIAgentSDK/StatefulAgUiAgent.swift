// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUIClient
import AGUICore
import AGUITools
import Foundation

/// Stateful AG-UI agent that automatically manages conversation history.
///
/// `StatefulAgUiAgent` provides a high-level, iOS-friendly API for building
/// conversational AI interfaces. It automatically tracks message history per thread,
/// manages state updates, and provides convenient methods for common patterns.
///
/// ## Basic Usage
///
/// ```swift
/// let agent = StatefulAgUiAgent(baseURL: URL(string: "https://agent.example.com")!)
///
/// let stream = try await agent.chat(message: "Hello!")
/// for try await event in stream {
///     if let content = event as? TextMessageContentEvent {
///         print(content.delta, terminator: "")
///     }
/// }
/// ```
///
/// ## Advanced Configuration
///
/// ```swift
/// var config = StatefulAgUiAgentConfig(baseURL: agentURL)
/// config.systemPrompt = "You are a helpful AI assistant."
/// config.maxHistoryLength = 50
/// config.timeout = .seconds(60)
///
/// let agent = StatefulAgUiAgent(configuration: config)
///
/// // Multi-turn conversation
/// _ = try await agent.chat(message: "What's the weather?")
/// _ = try await agent.chat(message: "And tomorrow?") // Maintains context
/// ```
///
/// ## Thread Management
///
/// Each conversation can have its own thread with independent history:
///
/// ```swift
/// // Conversation 1
/// let stream1 = try await agent.chat(message: "Hello", threadId: "user-123")
///
/// // Conversation 2 (separate history)
/// let stream2 = try await agent.chat(message: "Hi", threadId: "user-456")
/// ```
///
/// ## Features
///
/// - **Automatic History**: User and assistant messages are tracked automatically
/// - **System Prompts**: Configurable system message for agent behavior
/// - **History Trimming**: Keeps conversations within token limits
/// - **State Management**: Tracks and updates agent state from events
/// - **Thread Safety**: Actor-based concurrency for safe multi-threaded use
///
/// - SeeAlso: ``StatefulAgUiAgentConfig``, ``ConversationHistoryManager``
public final class StatefulAgUiAgent: Sendable {
    /// The underlying HTTP agent for communication.
    private let httpAgent: HttpAgent

    /// Injected transport used in place of `httpAgent` when present (test path).
    private let agentTransport: (any AgentTransport)?

    /// Manager for conversation histories across threads.
    private let historyManager: ConversationHistoryManager

    /// Configuration for this agent.
    public let config: StatefulAgUiAgentConfig

    /// Actor for managing current state (thread-safe).
    private let stateManager: StateManager

    /// Optional tool execution manager. Created when `config.toolRegistry` is set.
    private let toolExecutionManager: ToolExecutionManager?

    /// Collects the results of client-side tools per run. Set together with `toolExecutionManager`.
    let toolResultCollector: ToolResultCollector?

    /// The most follow-up runs sent in a row for one message in ``ToolResultMode/followUpRun``
    /// mode. Stops an agent that keeps calling client-side tools from looping forever.
    public static let maxToolFollowUpRuns = 10

    /// Creates a new stateful agent with a base URL.
    ///
    /// - Parameter baseURL: The base URL of the AG-UI agent server
    ///
    /// ## Example
    ///
    /// ```swift
    /// let agent = StatefulAgUiAgent(baseURL: URL(string: "https://agent.example.com")!)
    /// ```
    public convenience init(baseURL: URL) {
        self.init(configuration: StatefulAgUiAgentConfig(baseURL: baseURL))
    }

    /// Creates a new stateful agent with custom configuration.
    ///
    /// - Parameter configuration: The stateful agent configuration
    ///
    /// ## Example
    ///
    /// ```swift
    /// var config = StatefulAgUiAgentConfig(baseURL: agentURL)
    /// config.systemPrompt = "You are helpful"
    /// config.maxHistoryLength = 100
    ///
    /// let agent = StatefulAgUiAgent(configuration: config)
    /// ```
    public init(configuration: StatefulAgUiAgentConfig) {
        self.config = configuration
        let agent = HttpAgent(configuration: HttpAgentConfiguration(
            baseURL: configuration.baseURL,
            timeout: configuration.timeout,
            headers: configuration.buildHeaders(),
            debug: configuration.debug
        ))
        self.httpAgent = agent
        self.agentTransport = nil
        self.historyManager = ConversationHistoryManager()
        self.stateManager = StateManager(initialState: configuration.initialState)
        (self.toolExecutionManager, self.toolResultCollector) = Self.makeToolHandling(configuration)
    }

    /// Creates a stateful agent backed by a custom transport (test path).
    ///
    /// Use this initializer in tests to inject a mock transport instead of
    /// making real HTTP connections.
    init(transport: any AgentTransport, config: StatefulAgUiAgentConfig) {
        self.config = config
        let url = URL(string: "https://placeholder.local")!
        self.httpAgent = HttpAgent(baseURL: url)
        self.agentTransport = transport
        self.historyManager = ConversationHistoryManager()
        self.stateManager = StateManager(initialState: config.initialState)
        (self.toolExecutionManager, self.toolResultCollector) = Self.makeToolHandling(config)
    }

    /// Creates the tool execution manager when a registry is configured. Tool results go to a
    /// collector rather than being sent one by one: this agent records them in the history and
    /// sends them back according to ``StatefulAgUiAgentConfig/toolResultMode``.
    private static func makeToolHandling(
        _ config: StatefulAgUiAgentConfig
    ) -> (ToolExecutionManager?, ToolResultCollector?) {
        guard let registry = config.toolRegistry else { return (nil, nil) }
        let collector = ToolResultCollector()
        return (ToolExecutionManager(toolRegistry: registry, responseHandler: collector), collector)
    }

    /// Sends a chat message with automatic history management.
    ///
    /// This is a convenience method that delegates to ``sendMessage(message:threadId:state:includeSystemPrompt:)``
    /// with sensible defaults for casual chat interactions.
    ///
    /// - Parameters:
    ///   - message: The user's message text
    ///   - threadId: The conversation thread ID (default: "default")
    /// - Returns: Event stream from the agent
    /// - Throws: `ClientError` if the request fails
    ///
    /// ## Example
    ///
    /// ```swift
    /// let stream = try await agent.chat(message: "Hello!")
    /// for try await event in stream {
    ///     // Process events
    /// }
    /// ```
    public func chat(
        message: String,
        threadId: String = "default"
    ) async throws -> AsyncThrowingStream<any AGUIEvent, Error> {
        let currentState = await stateManager.currentState()
        return try await sendMessage(
            message: message,
            threadId: threadId,
            state: currentState,
            includeSystemPrompt: true
        )
    }

    /// Sends a message with full control over state and system prompt.
    ///
    /// This method provides complete control over the message sending process,
    /// including custom state and system prompt inclusion.
    ///
    /// Each call is one run: the copy operations of its `STATE_DELTA` events, those of its
    /// follow-up runs included, share one `PatchApplicator.CopyBudget`. A delta that cannot be
    /// applied, one whose copies do not fit included, leaves the state unchanged.
    ///
    /// - Parameters:
    ///   - message: The user's message text
    ///   - threadId: The conversation thread ID
    ///   - state: Custom state to send (defaults to current state)
    ///   - includeSystemPrompt: Whether to add system prompt for new threads (default: true)
    /// - Returns: Event stream from the agent
    /// - Throws: `ClientError` if the request fails, or `CancellationError` if the thread is
    ///   cleared or the task cancelled before the request is sent
    ///
    /// ## Example
    ///
    /// ```swift
    /// let customState = Data("{\"mode\":\"creative\"}".utf8)
    /// let stream = try await agent.sendMessage(
    ///     message: "Tell me a story",
    ///     threadId: "story-session",
    ///     state: customState,
    ///     includeSystemPrompt: true
    /// )
    /// ```
    public func sendMessage(
        message: String,
        threadId: String,
        state: State?,
        includeSystemPrompt: Bool
    ) async throws -> AsyncThrowingStream<any AGUIEvent, Error> {
        // Record the user message, with the system prompt first in a new thread, and apply the
        // history limit. Writes from this conversation stop once the thread is cleared, so the
        // generation is read in the same step.
        let systemPrompt = includeSystemPrompt ? config.systemPrompt : nil
        let (history, generation) = await historyManager.beginTurn(
            UserMessage(id: "usr_\(UUID().uuidString)", content: message),
            systemMessage: systemPrompt.map { SystemMessage(id: "sys_\(UUID().uuidString)", content: $0) },
            in: threadId,
            maxLength: config.maxHistoryLength
        )

        // Use the provided state or the current state
        let stateToUse: State
        if let providedState = state {
            stateToUse = providedState
        } else {
            stateToUse = await stateManager.currentState()
        }

        let input = try await makeRunInput(
            threadId: threadId,
            runId: "run_\(UUID().uuidString)",
            parentRunId: nil,
            messages: history,
            state: stateToUse
        )

        // The thread may have been cleared while the tools were looked up: don't send it then.
        guard await historyManager.generation(of: threadId) == generation else {
            throw CancellationError()
        }
        try Task.checkCancellation()

        // Start the request now, so connection errors are still thrown from this call.
        let stream = try await startRun(input)
        return runConversation(
            firstInput: input, firstStream: stream, threadId: threadId, generation: generation, state: stateToUse
        )
    }

    /// Retrieves the conversation history for a thread.
    ///
    /// - Parameter threadId: The thread ID (default: "default")
    /// - Returns: Array of messages in chronological order
    ///
    /// ## Example
    ///
    /// ```swift
    /// let history = await agent.history(for: "chat-session")
    /// print("Conversation has \(history.count) messages")
    /// ```
    public func history(for threadId: String = "default") async -> [any Message] {
        await historyManager.history(for: threadId)
    }

    /// Clears conversation history for one or all threads.
    ///
    /// - Parameter threadId: The thread ID to clear, or `nil` to clear all threads
    ///
    /// ## Example
    ///
    /// ```swift
    /// // Clear specific thread
    /// await agent.clearHistory(threadId: "chat-1")
    ///
    /// // Clear all threads
    /// await agent.clearHistory()
    /// ```
    public func clearHistory(threadId: String? = nil) async {
        await historyManager.clear(threadId: threadId)
    }

    // MARK: - Private Helpers

    /// Builds the input for a run: the given history, the configured context and, when a
    /// tool registry is configured, its tool definitions.
    private func makeRunInput(
        threadId: String,
        runId: String,
        parentRunId: String?,
        messages: [any Message],
        state: State
    ) async throws -> RunAgentInput {
        let baseInput = try RunAgentInput.builder()
            .threadId(threadId)
            .runId(runId)
            .messages(messages)
            .state(state)
            .build()
        let tools = await config.toolRegistry?.allTools() ?? baseInput.tools
        return RunAgentInput(
            threadId: baseInput.threadId,
            runId: baseInput.runId,
            parentRunId: parentRunId ?? baseInput.parentRunId,
            state: baseInput.state,
            messages: baseInput.messages,
            tools: tools,
            context: config.context.isEmpty ? baseInput.context : config.context,
            forwardedProps: baseInput.forwardedProps
        )
    }

    /// Sends `input` and returns the run's events, passed through the tool execution
    /// manager when a tool registry is configured.
    private func startRun(_ input: RunAgentInput) async throws -> AsyncThrowingStream<any AGUIEvent, Error> {
        let rawStream: AsyncThrowingStream<any AGUIEvent, Error>
        if let transport = agentTransport {
            // Test path: transport yields events directly
            rawStream = Self.rejectingLifecycleViolations(transport.run(input: input))
        } else {
            // Production path: httpAgent performs SSE over HTTP
            let events = try await httpAgent.run(input, endpoint: config.endpoint)
            rawStream = Self.rejectingLifecycleViolations(events)
        }
        guard let manager = toolExecutionManager else { return rawStream }
        await toolResultCollector?.begin(runId: input.runId)
        return await manager.processEventStream(rawStream, threadId: input.threadId, runId: input.runId)
    }

    private static func rejectingLifecycleViolations<S: AsyncSequence>(
        _ events: S
    ) -> AsyncThrowingStream<any AGUIEvent, Error> where S.Element == any AGUIEvent {
        AsyncThrowingStream { continuation in
            let task = Task {
                var lifecycle = RunLifecycle()
                do {
                    for try await event in events {
                        try lifecycle.advance(with: event)
                        continuation.yield(event)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Delivers the events of the first run and, in ``ToolResultMode/followUpRun`` mode, of
    /// the follow-up runs that send client-side tool results back, all on one stream.
    ///
    /// `state` is the state the first run was sent with. Each follow-up run is sent with that
    /// state as the previous run's `STATE_SNAPSHOT` and `STATE_DELTA` events left it.
    ///
    /// `generation` is the thread's clear generation when the conversation started: once the
    /// thread is cleared, nothing more is recorded in it and no follow-up run is sent.
    private func runConversation(
        firstInput: RunAgentInput,
        firstStream: AsyncThrowingStream<any AGUIEvent, Error>,
        threadId: String,
        generation: Int,
        state: State
    ) -> AsyncThrowingStream<any AGUIEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                // The copy budgets of this sendMessage call, shared by the STATE_DELTA events
                // of its first run and its follow-up runs: one for the agent-wide state, one
                // for the state this conversation sends. RUN_STARTED from the server never
                // starts a new one.
                var budgets = CopyBudgets()
                do {
                    var input = firstInput
                    var stream = firstStream
                    var state = state
                    var followUpRuns = 0
                    while true {
                        let outcome: RunOutcome
                        do {
                            outcome = try await self.trackRun(
                                stream: stream, threadId: threadId, generation: generation,
                                state: state, copyBudgets: &budgets, continuation: continuation
                            )
                        } catch {
                            // Keep the results of tools that completed, stop collecting this
                            // run, and report the stream's own error.
                            _ = await self.recordToolResults(runId: input.runId, threadId: threadId, generation: generation)
                            throw error
                        }
                        state = outcome.state
                        if Task.isCancelled {
                            await self.settleCancelledRun(
                                runId: input.runId, callIds: outcome.callIds, threadId: threadId, generation: generation
                            )
                            break
                        }
                        let answeredCalls = await self.recordToolResults(
                            runId: input.runId, threadId: threadId, generation: generation
                        )
                        // Only a run that finished successfully, in a thread not cleared since, is continued.
                        guard !answeredCalls.isEmpty,
                              outcome.canFollowUp,
                              self.config.toolResultMode == .followUpRun,
                              followUpRuns < Self.maxToolFollowUpRuns,
                              !Task.isCancelled,
                              let messages = await self.historyManager.followUpMessages(
                                  answering: answeredCalls,
                                  in: threadId,
                                  maxLength: self.config.maxHistoryLength,
                                  generation: generation
                              )
                        else { break }

                        // Send the results back with the whole conversation and the tools,
                        // so the agent can continue where it left off.
                        followUpRuns += 1
                        input = try await self.makeRunInput(
                            threadId: threadId,
                            runId: "run_\(UUID().uuidString)",
                            parentRunId: input.runId,
                            messages: messages,
                            state: state
                        )
                        // The thread may have been cleared while the tools were looked up.
                        guard await self.historyManager.generation(of: threadId) == generation,
                              !Task.isCancelled
                        else { break }
                        stream = try await self.startRun(input)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Consumes one run's event stream: yields every event to `continuation` and records
    /// assistant messages, tool calls and state updates in the thread history.
    ///
    /// Does not finish `continuation`: the caller may continue with a follow-up run.
    ///
    /// - Parameters:
    ///   - state: The state the run was sent with.
    ///   - copyBudgets: The copy budgets of the `sendMessage` call this run belongs to.
    /// - Returns: The run's outcome: `state` updated by its `STATE_SNAPSHOT` and `STATE_DELTA`
    ///   events, and whether its last run finished successfully.
    private func trackRun(
        stream: AsyncThrowingStream<any AGUIEvent, Error>,
        threadId: String,
        generation: Int,
        state: State,
        copyBudgets: inout CopyBudgets,
        continuation: AsyncThrowingStream<any AGUIEvent, Error>.Continuation
    ) async throws -> RunOutcome {
        var runState = state
        // True only after RUN_FINISHED with outcome `.success` or none (older servers), and
        // reset by RUN_STARTED: RUN_ERROR, `.cancelled`, `.interrupt` or a stream that ends
        // early leave it false.
        var canFollowUp = false
        // The text message being streamed (between TEXT_MESSAGE_START and TEXT_MESSAGE_END).
        var textMessage: AssistantMessage?
        // Tool calls being received, by call ID, in the order they started. Each is recorded
        // in its assistant message once complete, at the next point where history is written.
        var calls = ToolCallDrafts()
        // The assistant message that tool calls without a parent (or open text) join.
        var callsMessageId: String?
        let patchApplicator = PatchApplicator()

        var events = stream.makeAsyncIterator()
        while true {
            let next: (any AGUIEvent)?
            do {
                next = try await events.next()
            } catch {
                // The run failed: still record its text and complete calls (their results are
                // recorded by the caller), then rethrow. A call whose arguments were cut off
                // is left out: it never ran, and its partial arguments would be sent again.
                if let text = textMessage {
                    await historyManager.record(text, to: threadId, generation: generation)
                }
                await closeCalls(&calls, threadId: threadId, generation: generation)
                throw error
            }
            guard let event = next else { break }

            // Yield the event downstream
            continuation.yield(event)

            // Track assistant messages, tool calls, and state
            switch event {

            // MARK: Text messages

            case let start as TextMessageStartEvent:
                // Calls made so far are complete once the agent starts writing text.
                await recordCalls(calls.takeComplete(), threadId: threadId, generation: generation)
                callsMessageId = nil
                let recorded = await historyManager.history(for: threadId)
                    .last { $0.id == start.messageId } as? AssistantMessage
                textMessage = AssistantMessage(
                    id: start.messageId, content: recorded?.content ?? "", name: recorded?.name
                )

            case let content as TextMessageContentEvent:
                if let msg = textMessage, msg.id == content.messageId {
                    textMessage = AssistantMessage(
                        id: msg.id,
                        content: (msg.content ?? "") + content.delta,
                        name: msg.name
                    )
                }

            case let end as TextMessageEndEvent:
                if let msg = textMessage, msg.id == end.messageId {
                    await self.historyManager.record(msg, to: threadId, generation: generation)
                    textMessage = nil
                    await recordCalls(calls.takeComplete(), threadId: threadId, generation: generation)
                    callsMessageId = nil
                }

            // MARK: Tool calls

            case let start as ToolCallStartEvent:
                // A start for a call this run already made reopens it: its arguments continue.
                if calls.reopen(start.toolCallId) {
                    break
                }
                // The call belongs to the message the server names; without one, to the text
                // message being streamed, else to the message the previous calls joined.
                let messageId = start.parentMessageId ?? textMessage?.id ?? callsMessageId
                    ?? "asst_\(UUID().uuidString)"
                if textMessage == nil {
                    callsMessageId = messageId
                }
                calls.start(id: start.toolCallId, name: start.toolCallName, messageId: messageId)

            case let args as ToolCallArgsEvent:
                calls.append(args.delta, to: args.toolCallId)

            case let end as ToolCallEndEvent:
                calls.complete(end.toolCallId)

            case let result as ToolCallResultEvent:
                // The server answered a call: record the complete calls first, so the result
                // follows its call.
                await recordCalls(calls.takeComplete(), threadId: threadId, generation: generation)
                callsMessageId = nil
                let toolMessage = ToolMessage(
                    id: result.messageId,
                    content: result.content,
                    toolCallId: result.toolCallId
                )
                await self.historyManager.insertToolResult(toolMessage, to: threadId, generation: generation)

            // MARK: State events

            case let snapshot as StateSnapshotEvent:
                await self.stateManager.updateState(snapshot.snapshot)
                runState = snapshot.snapshot

            case let delta as StateDeltaEvent:
                let currentState = await self.stateManager.currentState()
                if let newState = try? patchApplicator.apply(
                    patch: delta.delta,
                    to: currentState,
                    copyBudget: &copyBudgets.agentState
                ) {
                    await self.stateManager.updateState(newState)
                }
                if let newRunState = try? patchApplicator.apply(
                    patch: delta.delta,
                    to: runState,
                    copyBudget: &copyBudgets.conversationState
                ) {
                    runState = newRunState
                }

            case is RunStartedEvent:
                canFollowUp = false
                // A new run's calls are its own, also when it reuses an ID.
                await closeCalls(&calls, threadId: threadId, generation: generation)

            case is RunErrorEvent:
                canFollowUp = false

            case let finished as RunFinishedEvent:
                switch finished.outcome {
                case .success, nil:
                    canFollowUp = true
                case .cancelled, .interrupt:
                    canFollowUp = false
                }

            case let msgSnapshot as MessagesSnapshotEvent:
                // Replace the thread history with the authoritative snapshot.
                await self.historyManager.replace(msgSnapshot.messages, in: threadId, generation: generation)
                // Calls the snapshot already holds keep the snapshot's entry, so they aren't
                // recorded a second time. Their drafts continue from the snapshot's arguments, and
                // update its entry when the call is recorded. Closed calls it omits are gone.
                let restated = msgSnapshot.messages.compactMap { $0 as? AssistantMessage }
                calls.reconcile(with: restated.flatMap { $0.toolCalls ?? [] })
                if let text = textMessage, let message = restated.last(where: { $0.id == text.id }) {
                    textMessage = AssistantMessage(id: text.id, content: message.content ?? "", name: message.name)
                }

            default:
                break
            }
        }

        // What is still pending when the run ends is recorded too. This is where a client-side
        // tool call lands: it ends the run with no TEXT_MESSAGE_END or TOOL_CALL_RESULT after
        // it, and used to be dropped from the history. A call that never got TOOL_CALL_END is
        // left out: it never ran, and its partial arguments would be sent again.
        if let text = textMessage {
            await historyManager.record(text, to: threadId, generation: generation)
        }
        let callIds = calls.ids
        await closeCalls(&calls, threadId: threadId, generation: generation)
        return RunOutcome(state: runState, canFollowUp: canFollowUp, callIds: callIds)
    }

    /// Records a run's remaining complete calls and forgets its drafts. A call that was recorded,
    /// then reopened and cut off, is removed again: it never ran.
    private func closeCalls(_ calls: inout ToolCallDrafts, threadId: String, generation: Int) async {
        await recordCalls(calls.takeComplete(), threadId: threadId, generation: generation)
        for id in calls.cutOffReopenedIds {
            await historyManager.removeUnansweredToolCall(id, in: threadId, generation: generation)
        }
        calls = ToolCallDrafts()
    }

    /// Records tool calls in their assistant messages, in the order the calls started. A call
    /// joins the message with its ID when the history has one; otherwise a message is added.
    /// A call the history already holds (from a messages snapshot) is updated in place.
    private func recordCalls(_ drafts: [ToolCallDraft], threadId: String, generation: Int) async {
        var messageIds: [String] = []
        var callsByMessage: [String: [ToolCall]] = [:]
        for draft in drafts {
            if draft.isInHistory,
               await historyManager.updateToolCall(draft.call, in: threadId, generation: generation) {
                continue
            }
            if callsByMessage[draft.messageId] == nil {
                messageIds.append(draft.messageId)
            }
            callsByMessage[draft.messageId, default: []].append(draft.call)
        }
        for messageId in messageIds {
            let message = AssistantMessage(id: messageId, content: nil, toolCalls: callsByMessage[messageId])
            await historyManager.record(message, to: threadId, generation: generation)
        }
    }

    private func settleCancelledRun(runId: String, callIds: [String], threadId: String, generation: Int) async {
        let executing = await toolExecutionManager?.executingCallIds(runId: runId) ?? []
        await recordToolResults(runId: runId, threadId: threadId, generation: generation, keepsCollecting: true)
        // Calls that never ran don't stay without an answer, which the next message would send.
        for id in callIds where !executing.contains(id) {
            await historyManager.removeUnansweredToolCall(id, in: threadId, generation: generation)
        }
        await withTaskGroup(of: Void.self) { group in
            for id in executing {
                group.addTask {
                    await self.toolExecutionManager?.waitForExecution(toolCallId: id, runId: runId)
                    await self.recordToolResults(
                        runId: runId, threadId: threadId, generation: generation, keepsCollecting: true
                    )
                }
            }
        }
        await recordToolResults(runId: runId, threadId: threadId, generation: generation)
    }

    /// Records the results of client-side tools executed during run `runId`, each right after
    /// the assistant message that made the call.
    ///
    /// A result whose call is no longer in the history is dropped.
    ///
    /// - Returns: The IDs of the calls whose results were recorded.
    @discardableResult
    private func recordToolResults(
        runId: String, threadId: String, generation: Int, keepsCollecting: Bool = false
    ) async -> Set<String> {
        guard let collector = toolResultCollector else { return [] }
        var recorded: Set<String> = []
        for result in await collector.takeResults(runId: runId, keepsCollecting: keepsCollecting) {
            if await historyManager.insertToolResult(result, to: threadId, generation: generation) {
                recorded.insert(result.toolCallId)
            }
        }
        return recorded
    }
}

// MARK: - Tool call drafts

/// A tool call being received from the event stream.
private struct ToolCallDraft {
    let id: String
    let name: String
    /// The assistant message the call belongs to.
    let messageId: String
    var arguments = ""
    /// Whether `TOOL_CALL_END` arrived, and no later start reopened the call.
    var isComplete = false
    /// Whether a later start reopened the call.
    var isReopened = false
    /// Whether the call was handed out for recording and not reopened since.
    var isTaken = false
    /// Whether the history already holds the call (recorded earlier, or by a messages snapshot).
    var isInHistory = false

    var call: ToolCall {
        ToolCall(id: id, function: FunctionCall(name: name, arguments: arguments))
    }
}

/// The tool calls of one run, one draft per call ID, in start order. A recorded call keeps its
/// draft, because a later start with the same ID reopens it.
private struct ToolCallDrafts {
    private var drafts: [ToolCallDraft] = []

    mutating func start(id: String, name: String, messageId: String) {
        drafts.append(ToolCallDraft(id: id, name: name, messageId: messageId))
    }

    /// Reopens a call for more arguments. Returns `false` when there is no such call.
    mutating func reopen(_ id: String) -> Bool {
        guard let index = drafts.firstIndex(where: { $0.id == id }) else { return false }
        drafts[index].isComplete = false
        drafts[index].isReopened = true
        drafts[index].isTaken = false
        return true
    }

    mutating func append(_ delta: String, to id: String) {
        guard let index = drafts.firstIndex(where: { $0.id == id }), !drafts[index].isComplete else { return }
        drafts[index].arguments += delta
    }

    mutating func complete(_ id: String) {
        guard let index = drafts.firstIndex(where: { $0.id == id }) else { return }
        drafts[index].isComplete = true
    }

    /// Marks a snapshot's calls as already in the history, with its arguments, and drops the
    /// closed calls it omits.
    mutating func reconcile(with snapshotCalls: [ToolCall]) {
        let arguments = Dictionary(snapshotCalls.map { ($0.id, $0.function.arguments) }, uniquingKeysWith: { $1 })
        drafts.removeAll { $0.isComplete && arguments[$0.id] == nil }
        for index in drafts.indices {
            guard let restated = arguments[drafts[index].id] else { continue }
            drafts[index].arguments = restated
            drafts[index].isInHistory = true
        }
    }

    /// Returns the complete calls not returned before; calls still receiving arguments stay.
    mutating func takeComplete() -> [ToolCallDraft] {
        var complete: [ToolCallDraft] = []
        for index in drafts.indices where drafts[index].isComplete && !drafts[index].isTaken {
            complete.append(drafts[index])
            drafts[index].isTaken = true
            drafts[index].isInHistory = true
        }
        return complete
    }

    var ids: [String] {
        drafts.map(\.id)
    }

    /// The calls in the history that were reopened and never closed again.
    var cutOffReopenedIds: [String] {
        drafts.filter { $0.isInHistory && $0.isReopened && !$0.isComplete }.map(\.id)
    }
}

// MARK: - RunLifecycle

private struct RunLifecycle {
    private enum Phase {
        case open
        case finished
        case failed
    }

    private var phase = Phase.open
    private var openMessageIds: Set<String> = []
    private var openCallIds: Set<String> = []

    mutating func advance(with event: any AGUIEvent) throws {
        switch (phase, event) {
        case (_, is RunStartedEvent):
            self = RunLifecycle()
        case (.open, is RunErrorEvent), (.finished, is RunErrorEvent):
            phase = .failed
        case (.open, is RunFinishedEvent):
            guard openMessageIds.isEmpty else {
                throw AGUIProtocolError(
                    message: "Cannot send 'RUN_FINISHED' while messages are still active"
                )
            }
            guard openCallIds.isEmpty else {
                throw AGUIProtocolError(
                    message: "Cannot send 'RUN_FINISHED' while tool calls are still active"
                )
            }
            phase = .finished
        case (.open, let start as TextMessageStartEvent):
            openMessageIds.insert(start.messageId)
        case (.open, let end as TextMessageEndEvent):
            openMessageIds.remove(end.messageId)
        case (.open, let start as ToolCallStartEvent):
            openCallIds.insert(start.toolCallId)
        case (.open, let end as ToolCallEndEvent):
            openCallIds.remove(end.toolCallId)
        case (.open, _):
            break
        case (.finished, _), (.failed, _):
            throw AGUIProtocolError(
                message: "Cannot send event type '\(event.eventType.rawValue)': the run has already closed"
            )
        }
    }
}

// MARK: - RunOutcome

/// How one run ended, as ``StatefulAgUiAgent`` tracked it.
private struct RunOutcome {
    /// The state the run was sent with, updated by its state events.
    let state: State
    /// Whether the stream's last run finished successfully, so its tool results can be sent
    /// back in a follow-up run.
    let canFollowUp: Bool
    /// The calls the run made.
    let callIds: [String]
}

// MARK: - CopyBudgets

/// The JSON Patch copy budgets of one ``StatefulAgUiAgent/sendMessage(message:threadId:state:includeSystemPrompt:)``
/// call. Each `STATE_DELTA` is applied to two states, so each has its own budget.
private struct CopyBudgets {
    /// For the agent-wide state.
    var agentState = PatchApplicator.CopyBudget()
    /// For the state the conversation sends with its follow-up runs.
    var conversationState = PatchApplicator.CopyBudget()
}

// MARK: - StateManager

/// Thread-safe actor for managing agent state.
private actor StateManager {
    private var currentStateValue: State

    init(initialState: State) {
        self.currentStateValue = initialState
    }

    func currentState() -> State {
        currentStateValue
    }

    func updateState(_ newState: State) {
        currentStateValue = newState
    }
}
