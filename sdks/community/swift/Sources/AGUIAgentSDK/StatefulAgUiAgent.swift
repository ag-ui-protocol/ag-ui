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
    /// - Parameters:
    ///   - message: The user's message text
    ///   - threadId: The conversation thread ID
    ///   - state: Custom state to send (defaults to current state)
    ///   - includeSystemPrompt: Whether to add system prompt for new threads (default: true)
    /// - Returns: Event stream from the agent
    /// - Throws: `ClientError` if the request fails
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
        // Get conversation history for this thread
        var history = await historyManager.history(for: threadId)

        // Add system prompt if it's the first message and includeSystemPrompt is true
        if history.isEmpty && includeSystemPrompt, let systemPrompt = config.systemPrompt {
            let systemMessage = SystemMessage(
                id: "sys_\(UUID().uuidString)",
                content: systemPrompt
            )
            await historyManager.append(message: systemMessage, to: threadId)
            history.append(systemMessage)
        }

        // Create and add the user message
        let userMessage = UserMessage(
            id: "usr_\(UUID().uuidString)",
            content: message
        )
        await historyManager.append(message: userMessage, to: threadId)
        history.append(userMessage)

        // Apply history length limit if configured
        if config.maxHistoryLength > 0 {
            await historyManager.trim(threadId: threadId, maxLength: config.maxHistoryLength)
            history = await historyManager.history(for: threadId)
        }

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

        // Writes from this conversation stop once the thread is cleared.
        let generation = await historyManager.generation(of: threadId)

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
            rawStream = transport.run(input: input)
        } else {
            // Production path: httpAgent performs SSE over HTTP
            let events = try await httpAgent.run(input, endpoint: config.endpoint)
            rawStream = AsyncThrowingStream { continuation in
                let task = Task {
                    do {
                        for try await event in events { continuation.yield(event) }
                        continuation.finish()
                    } catch { continuation.finish(throwing: error) }
                }
                continuation.onTermination = { _ in task.cancel() }
            }
        }
        guard let manager = toolExecutionManager else { return rawStream }
        await toolResultCollector?.begin(runId: input.runId)
        return await manager.processEventStream(rawStream, threadId: input.threadId, runId: input.runId)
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
                                state: state, continuation: continuation
                            )
                        } catch {
                            // Keep the results of tools that completed, stop collecting this
                            // run, and report the stream's own error.
                            _ = await self.recordToolResults(runId: input.runId, threadId: threadId, generation: generation)
                            throw error
                        }
                        state = outcome.state
                        let hasToolResults = await self.recordToolResults(
                            runId: input.runId, threadId: threadId, generation: generation
                        )
                        let isCleared = await self.historyManager.generation(of: threadId) != generation
                        // Only a run that finished successfully, in a thread not cleared since, is continued.
                        guard hasToolResults,
                              !isCleared,
                              outcome.canFollowUp,
                              self.config.toolResultMode == .followUpRun,
                              followUpRuns < Self.maxToolFollowUpRuns,
                              !Task.isCancelled
                        else { break }

                        // Send the results back with the whole conversation and the tools,
                        // so the agent can continue where it left off.
                        followUpRuns += 1
                        if self.config.maxHistoryLength > 0 {
                            await self.historyManager.trim(threadId: threadId, maxLength: self.config.maxHistoryLength)
                        }
                        input = try await self.makeRunInput(
                            threadId: threadId,
                            runId: "run_\(UUID().uuidString)",
                            parentRunId: input.runId,
                            messages: await self.historyManager.history(for: threadId),
                            state: state
                        )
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
    /// - Parameter state: The state the run was sent with.
    /// - Returns: The run's outcome: `state` updated by its `STATE_SNAPSHOT` and `STATE_DELTA`
    ///   events, and whether its last run finished successfully.
    private func trackRun(
        stream: AsyncThrowingStream<any AGUIEvent, Error>,
        threadId: String,
        generation: Int,
        state: State,
        continuation: AsyncThrowingStream<any AGUIEvent, Error>.Continuation
    ) async throws -> RunOutcome {
        var runState = state
        // True only after RUN_FINISHED with outcome `.success` or none (older servers), and
        // reset by RUN_STARTED: RUN_ERROR, `.cancelled`, `.interrupt` or a stream that ends
        // early leave it false.
        var canFollowUp = false
        var currentAssistantMessage: AssistantMessage?
        // The text message between TEXT_MESSAGE_START and TEXT_MESSAGE_END, if any.
        var openTextMessageId: String?
        let patchApplicator = PatchApplicator()

        var events = stream.makeAsyncIterator()
        while true {
            let next: (any AGUIEvent)?
            do {
                next = try await events.next()
            } catch {
                // The run failed: still record the message it was building, then rethrow.
                if let pending = currentAssistantMessage {
                    await historyManager.record(pending, to: threadId, generation: generation)
                }
                throw error
            }
            guard let event = next else { break }

            // Yield the event downstream
            continuation.yield(event)

            // Track assistant messages, tool calls, and state
            switch event {

            // MARK: Text messages

            case let start as TextMessageStartEvent:
                // A message that so far holds only tool calls (for example a client-side tool
                // call, which gets no TOOL_CALL_RESULT from the server) is complete once the
                // agent starts writing text: record it instead of overwriting it.
                if let pending = currentAssistantMessage, !(pending.toolCalls ?? []).isEmpty {
                    await self.historyManager.record(pending, to: threadId, generation: generation)
                }
                openTextMessageId = start.messageId
                currentAssistantMessage = AssistantMessage(
                    id: start.messageId,
                    content: ""
                )

            case let content as TextMessageContentEvent:
                if let msg = currentAssistantMessage, msg.id == content.messageId {
                    let updatedContent = (msg.content ?? "") + content.delta
                    currentAssistantMessage = AssistantMessage(
                        id: msg.id,
                        content: updatedContent,
                        name: msg.name,
                        toolCalls: msg.toolCalls
                    )
                }

            case let end as TextMessageEndEvent:
                if let msg = currentAssistantMessage, msg.id == end.messageId {
                    await self.historyManager.record(msg, to: threadId, generation: generation)
                    currentAssistantMessage = nil
                }
                if openTextMessageId == end.messageId {
                    openTextMessageId = nil
                }

            // MARK: Tool calls

            case let start as ToolCallStartEvent:
                let newCall = ToolCall(
                    id: start.toolCallId,
                    function: FunctionCall(name: start.toolCallName, arguments: "")
                )
                if let parentId = start.parentMessageId,
                   currentAssistantMessage?.id != parentId,
                   currentAssistantMessage == nil || currentAssistantMessage?.id != openTextMessageId {
                    // The server named the message that holds this call; it may already be in
                    // the history (recording merges into it). Anything pending is complete.
                    // A text message still streaming keeps the call, as when there's no parent.
                    if let pending = currentAssistantMessage {
                        await self.historyManager.record(pending, to: threadId, generation: generation)
                    }
                    currentAssistantMessage = AssistantMessage(id: parentId, content: nil, toolCalls: [newCall])
                } else if let msg = currentAssistantMessage {
                    var calls = msg.toolCalls ?? []
                    calls.append(newCall)
                    currentAssistantMessage = AssistantMessage(
                        id: msg.id,
                        content: msg.content,
                        name: msg.name,
                        toolCalls: calls
                    )
                } else {
                    currentAssistantMessage = AssistantMessage(
                        id: "asst_\(UUID().uuidString)",
                        content: nil,
                        toolCalls: [newCall]
                    )
                }

            case let args as ToolCallArgsEvent:
                if let msg = currentAssistantMessage,
                   let calls = msg.toolCalls,
                   let idx = calls.firstIndex(where: { $0.id == args.toolCallId }) {
                    let call = calls[idx]
                    let updatedCall = ToolCall(
                        id: call.id,
                        function: FunctionCall(
                            name: call.function.name,
                            arguments: call.function.arguments + args.delta
                        )
                    )
                    var updatedCalls = calls
                    updatedCalls[idx] = updatedCall
                    currentAssistantMessage = AssistantMessage(
                        id: msg.id,
                        content: msg.content,
                        name: msg.name,
                        toolCalls: updatedCalls
                    )
                }

            case is ToolCallEndEvent:
                // Do NOT append the assistant message here. For multi-tool-call sequences
                // (ToolCallStart→ToolCallEnd×N), appending at every ToolCallEnd caused N
                // duplicates in history. The assistant message is flushed at:
                //   • TextMessageEndEvent (text + optional tool calls)
                //   • The first ToolCallResultEvent (tool-call-only turns)
                break

            case let result as ToolCallResultEvent:
                // Flush a pending tool-call-only assistant message before recording the
                // tool result. This handles turns where ToolCallStart/End events fire
                // without a surrounding TextMessageStart/End envelope.
                if let msg = currentAssistantMessage {
                    await self.historyManager.record(msg, to: threadId, generation: generation)
                    currentAssistantMessage = nil
                }
                let toolMessage = ToolMessage(
                    id: result.messageId,
                    content: result.content,
                    toolCallId: result.toolCallId
                )
                await self.historyManager.append(message: toolMessage, to: threadId, generation: generation)

            // MARK: State events

            case let snapshot as StateSnapshotEvent:
                await self.stateManager.updateState(snapshot.snapshot)
                runState = snapshot.snapshot

            case let delta as StateDeltaEvent:
                let currentState = await self.stateManager.currentState()
                if let newState = try? patchApplicator.apply(patch: delta.delta, to: currentState) {
                    await self.stateManager.updateState(newState)
                }
                if let newRunState = try? patchApplicator.apply(patch: delta.delta, to: runState) {
                    runState = newRunState
                }

            case is RunStartedEvent, is RunErrorEvent:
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
                // Calls the snapshot already holds are kept as the snapshot has them: drop
                // them from the pending message, so they aren't recorded a second time.
                if let pending = currentAssistantMessage {
                    currentAssistantMessage = Self.removingCalls(in: msgSnapshot.messages, from: pending)
                }

            default:
                break
            }
        }

        // A message still pending when the run ends is recorded too. This is
        // where a client-side tool call lands: it ends the run with no TEXT_MESSAGE_END or
        // TOOL_CALL_RESULT after it, and used to be dropped from the history.
        if let pending = currentAssistantMessage {
            await historyManager.record(pending, to: threadId, generation: generation)
        }
        return RunOutcome(state: runState, canFollowUp: canFollowUp)
    }

    /// Returns `pending` without the tool calls that `messages` already hold, or `nil` when
    /// it held only tool calls and all of them are there.
    private static func removingCalls(in messages: [any Message], from pending: AssistantMessage) -> AssistantMessage? {
        let calls = pending.toolCalls ?? []
        let knownIds = Set(messages.flatMap { ($0 as? AssistantMessage)?.toolCalls?.map(\.id) ?? [] })
        let remaining = calls.filter { !knownIds.contains($0.id) }
        guard remaining.count != calls.count else { return pending }
        // A message with nil content was opened by a tool call, not by TEXT_MESSAGE_START.
        if remaining.isEmpty, pending.content == nil { return nil }
        return AssistantMessage(
            id: pending.id,
            content: pending.content,
            name: pending.name,
            toolCalls: remaining.isEmpty ? nil : remaining
        )
    }

    /// Records the results of client-side tools executed during run `runId`, each right after
    /// the assistant message that made the call.
    ///
    /// A result whose call is no longer in the history is dropped.
    ///
    /// - Returns: `true` when at least one tool result was recorded.
    private func recordToolResults(runId: String, threadId: String, generation: Int) async -> Bool {
        guard let collector = toolResultCollector else { return false }
        var recorded = false
        for result in await collector.takeResults(runId: runId) {
            if await historyManager.insertToolResult(result, to: threadId, generation: generation) {
                recorded = true
            }
        }
        return recorded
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
