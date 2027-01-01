// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
import Foundation

/// Thread-safe manager for conversation history across multiple threads.
///
/// `ConversationHistoryManager` maintains separate message histories for each
/// conversation thread, providing automatic trimming and thread-safe access.
///
/// ## Thread Management
///
/// Each thread has its own independent conversation history, identified by
/// a string thread ID (e.g., "default", "user-123", "session-abc").
///
/// ## History Trimming
///
/// When trimming, the manager preserves system messages while removing the
/// oldest user/assistant message pairs to fit within the specified limit.
///
/// ## Example
///
/// ```swift
/// let manager = ConversationHistoryManager()
///
/// // Add messages to a thread
/// await manager.append(
///     message: SystemMessage(id: "sys1", content: "You are helpful"),
///     to: "chat-1"
/// )
/// await manager.append(
///     message: UserMessage(id: "usr1", content: "Hello"),
///     to: "chat-1"
/// )
///
/// // Get history
/// let history = await manager.history(for: "chat-1")
/// print(history.count) // 2
///
/// // Trim to size
/// await manager.trim(threadId: "chat-1", maxLength: 10)
/// ```
actor ConversationHistoryManager {
    /// Storage for per-thread conversation histories.
    private var threadHistories: [String: [any Message]] = [:]

    /// How many times each thread was cleared, and how many times all threads were.
    private var threadClears: [String: Int] = [:]
    private var allClears = 0

    private static let unansweredError = "The conversation continued before this call got a result."

    /// Creates a new conversation history manager.
    public init() {}

    /// Appends a message to a thread's conversation history.
    ///
    /// - Parameters:
    ///   - message: The message to append
    ///   - threadId: The thread identifier
    ///   - generation: When set, the message is recorded only if the thread has not been
    ///     cleared since ``generation(of:)`` returned this value.
    /// - Returns: `true` when the message was recorded.
    @discardableResult
    public func append(message: any Message, to threadId: String, generation: Int? = nil) -> Bool {
        guard isCurrent(generation, threadId) else { return false }
        threadHistories[threadId, default: []].append(message)
        return true
    }

    /// The thread's clear generation: it changes every time the thread is cleared, so a run
    /// can capture it when it starts and stop writing once the user clears the thread.
    ///
    /// - Parameter threadId: The thread identifier
    /// - Returns: The current generation
    func generation(of threadId: String) -> Int {
        allClears + threadClears[threadId, default: 0]
    }

    /// Starts a turn: answers open calls with an error, adds the user message (after
    /// `systemMessage` when the thread is empty) and trims to `maxLength` when it is above zero.
    ///
    /// All of it happens in one step with reading the generation, so a clear comes either
    /// before the whole turn or after it, and then the returned generation is out of date.
    ///
    /// - Returns: The messages to send and the thread's clear generation.
    func beginTurn(
        _ userMessage: UserMessage,
        systemMessage: SystemMessage?,
        in threadId: String,
        maxLength: Int
    ) -> (messages: [any Message], generation: Int) {
        answerOpenCalls(in: threadId)
        if history(for: threadId).isEmpty, let systemMessage {
            append(message: systemMessage, to: threadId)
        }
        append(message: userMessage, to: threadId)
        if maxLength > 0 {
            trim(threadId: threadId, maxLength: maxLength)
        }
        return (history(for: threadId), generation(of: threadId))
    }

    /// Prepares the messages of a follow-up run that answers the calls `callIds`: checks the
    /// generation, answers the other open calls with an error, trims to `maxLength` when it is
    /// above zero (keeping those exchanges), and reads the history, in one step.
    ///
    /// - Returns: The messages to send, or `nil` when the thread was cleared since or no longer
    ///   holds each of the calls with its result.
    func followUpMessages(
        answering callIds: Set<String>,
        in threadId: String,
        maxLength: Int,
        generation: Int
    ) -> [any Message]? {
        guard isCurrent(generation, threadId) else { return nil }
        answerOpenCalls(in: threadId)
        if maxLength > 0 {
            trim(threadId: threadId, maxLength: maxLength, keeping: callIds)
        }
        let messages = history(for: threadId)
        let calls = Set(messages.flatMap { ($0 as? AssistantMessage)?.toolCalls?.map(\.id) ?? [] })
        let answered = Set(messages.compactMap { ($0 as? ToolMessage)?.toolCallId })
        return callIds.isSubset(of: calls.intersection(answered)) ? messages : nil
    }

    /// Replaces a thread's messages (for example with a messages snapshot). Unlike
    /// ``clear(threadId:)``, this does not change the thread's generation.
    ///
    /// - Returns: `true` when the messages were replaced.
    @discardableResult
    func replace(_ messages: [any Message], in threadId: String, generation: Int? = nil) -> Bool {
        guard isCurrent(generation, threadId) else { return false }
        threadHistories[threadId] = messages
        return true
    }

    private func isCurrent(_ generation: Int?, _ threadId: String) -> Bool {
        generation.map { $0 == self.generation(of: threadId) } ?? true
    }

    /// Records an assistant message. When the thread already has an assistant message with the
    /// same ID (a tool call can name an earlier message as its parent, or a messages snapshot
    /// recorded a message that is still streaming), the two are merged in place: `message`'s
    /// content replaces the recorded one unless it is empty (a tool-call-only update keeps the
    /// recorded text, while streamed text holds everything since the message started), and new
    /// tool calls are added after the recorded ones. Otherwise the message is appended.
    ///
    /// - Parameters:
    ///   - message: The assistant message to record
    ///   - threadId: The thread identifier
    ///   - generation: When set, recorded only if the thread has not been cleared since
    /// - Returns: `true` when the message was recorded.
    @discardableResult
    func record(_ message: AssistantMessage, to threadId: String, generation: Int? = nil) -> Bool {
        guard isCurrent(generation, threadId) else { return false }
        var messages = threadHistories[threadId] ?? []
        guard let index = messages.lastIndex(where: { $0.id == message.id }),
              let recorded = messages[index] as? AssistantMessage
        else {
            messages.append(message)
            threadHistories[threadId] = messages
            return true
        }
        let recordedCalls = recorded.toolCalls ?? []
        let newCalls = (message.toolCalls ?? []).filter { call in !recordedCalls.contains { $0.id == call.id } }
        let calls = recordedCalls + newCalls
        messages[index] = AssistantMessage(
            id: recorded.id,
            content: (message.content ?? "").isEmpty ? recorded.content : message.content,
            name: recorded.name ?? message.name,
            toolCalls: calls.isEmpty ? nil : calls,
            encryptedValue: recorded.encryptedValue
        )
        threadHistories[threadId] = messages
        return true
    }

    /// Replaces a recorded tool call with `call` (same ID), for example to complete the
    /// arguments of a call that a messages snapshot recorded while they were still streaming.
    /// The recorded `encryptedValue` is kept unless `call` has its own.
    ///
    /// - Returns: `true` when the thread holds the call and it was updated.
    @discardableResult
    func updateToolCall(_ call: ToolCall, in threadId: String, generation: Int? = nil) -> Bool {
        guard isCurrent(generation, threadId), var messages = threadHistories[threadId] else { return false }
        for index in messages.indices.reversed() {
            guard let message = messages[index] as? AssistantMessage,
                  var calls = message.toolCalls,
                  let callIndex = calls.firstIndex(where: { $0.id == call.id })
            else { continue }
            calls[callIndex] = ToolCall(
                id: call.id,
                function: call.function,
                encryptedValue: call.encryptedValue ?? calls[callIndex].encryptedValue
            )
            messages[index] = AssistantMessage(
                id: message.id,
                content: message.content,
                name: message.name,
                toolCalls: calls,
                encryptedValue: message.encryptedValue
            )
            threadHistories[threadId] = messages
            return true
        }
        return false
    }

    /// Removes a recorded tool call that has no result, and its message when nothing else is
    /// left in it. Used for a call that was reopened and then cut off, or whose
    /// run was cancelled.
    func removeUnansweredToolCall(_ callId: String, in threadId: String, generation: Int? = nil) {
        guard isCurrent(generation, threadId), var messages = threadHistories[threadId],
              !messages.contains(where: { ($0 as? ToolMessage)?.toolCallId == callId }),
              let index = messages.lastIndex(where: { message in
                  (message as? AssistantMessage)?.toolCalls?.contains { $0.id == callId } ?? false
              }),
              let message = messages[index] as? AssistantMessage
        else { return }
        let calls = (message.toolCalls ?? []).filter { $0.id != callId }
        if calls.isEmpty, (message.content ?? "").isEmpty {
            messages.remove(at: index)
        } else {
            messages[index] = AssistantMessage(
                id: message.id,
                content: message.content,
                name: message.name,
                toolCalls: calls.isEmpty ? nil : calls,
                encryptedValue: message.encryptedValue
            )
        }
        threadHistories[threadId] = messages
    }

    /// Records a tool result directly after the assistant message that made the call
    /// (and after any results already recorded for that message), so every call is
    /// immediately followed by its results — the order LLM providers expect.
    /// Drops the result when no message in the thread made the call (for example, the
    /// thread was cleared while the tool ran): a result without its call is invalid history.
    /// Also drops it when the call already has a result (for example, from a messages snapshot),
    /// unless that result is the error an open call was answered with: it takes its place then.
    ///
    /// - Parameters:
    ///   - toolMessage: The tool result to record
    ///   - threadId: The thread identifier
    ///   - generation: When set, recorded only if the thread has not been cleared since
    /// - Returns: `true` when the result was recorded.
    @discardableResult
    func insertToolResult(_ toolMessage: ToolMessage, to threadId: String, generation: Int? = nil) -> Bool {
        guard isCurrent(generation, threadId) else { return false }
        var messages = threadHistories[threadId] ?? []
        guard let callIndex = lastIndex(ofCall: toolMessage.toolCallId, in: messages) else {
            return false
        }
        if let answerIndex = firstIndex(ofAnswerTo: toolMessage.toolCallId, after: callIndex, in: messages) {
            guard isUnansweredError(messages[answerIndex]) else { return false }
            messages[answerIndex] = toolMessage
        } else {
            messages.insert(toolMessage, at: endOfResults(after: callIndex, in: messages))
        }
        threadHistories[threadId] = messages
        return true
    }

    private func answerOpenCalls(in threadId: String) {
        guard var messages = threadHistories[threadId] else { return }
        var answered: Set<String> = []
        for index in messages.indices.reversed() {
            if let result = messages[index] as? ToolMessage {
                answered.insert(result.toolCallId)
            }
            guard let calls = (messages[index] as? AssistantMessage)?.toolCalls else { continue }
            let open = calls.filter { answered.remove($0.id) == nil }
            let answers = open.map {
                ToolMessage(
                    id: "msg_\(UUID().uuidString)",
                    content: Self.unansweredError,
                    toolCallId: $0.id,
                    error: Self.unansweredError
                )
            }
            messages.insert(contentsOf: answers, at: endOfResults(after: index, in: messages))
        }
        threadHistories[threadId] = messages
    }

    private func isUnansweredError(_ message: any Message) -> Bool {
        (message as? ToolMessage)?.error == Self.unansweredError
    }

    private func lastIndex(ofCall callId: String, in messages: [any Message]) -> Int? {
        messages.lastIndex { ($0 as? AssistantMessage)?.toolCalls?.contains { $0.id == callId } ?? false }
    }

    private func firstIndex(ofAnswerTo callId: String, after index: Int, in messages: [any Message]) -> Int? {
        messages[(index + 1)...].firstIndex { ($0 as? ToolMessage)?.toolCallId == callId }
    }

    private func endOfResults(after index: Int, in messages: [any Message]) -> Int {
        messages[(index + 1)...].firstIndex { $0.role != .tool } ?? messages.endIndex
    }

    /// Retrieves the conversation history for a thread.
    ///
    /// - Parameter threadId: The thread identifier
    /// - Returns: Array of messages in chronological order, or empty if no history exists
    public func history(for threadId: String) -> [any Message] {
        threadHistories[threadId] ?? []
    }

    /// Trims conversation history to fit within a maximum length.
    ///
    /// This method preserves the system message (if present) and removes the oldest
    /// messages to fit within `maxLength`. The system message does not count toward
    /// the limit.
    ///
    /// An assistant message with tool calls and the tool results after it are kept or removed
    /// together, so a request never holds a result without its call. When the newest such
    /// exchange alone exceeds `maxLength` (and `maxLength` is above zero), it is kept whole.
    ///
    /// - Parameters:
    ///   - threadId: The thread identifier
    ///   - maxLength: Maximum number of messages to keep (excluding system message)
    ///   - callIds: Calls whose exchanges must be kept. Everything from the oldest of them on
    ///     stays, even when that exceeds `maxLength`; the next trim applies the limit again.
    ///
    /// ## Example
    ///
    /// ```swift
    /// // Given: [SystemMessage, User1, Assistant1, User2, Assistant2, User3]
    /// await manager.trim(threadId: "chat", maxLength: 3)
    /// // Result: [SystemMessage, User2, Assistant2, User3]
    /// ```
    public func trim(threadId: String, maxLength: Int, keeping callIds: Set<String> = []) {
        guard let history = threadHistories[threadId], history.count > maxLength else {
            return
        }

        // The system message at the beginning is kept and not counted.
        let systemMessage = history.first as? SystemMessage
        let messages = systemMessage == nil ? history[...] : history.dropFirst()

        // Each group is one message plus the tool results that follow it.
        var groups: [[any Message]] = []
        for message in messages {
            if message.role == .tool, !groups.isEmpty {
                groups[groups.count - 1].append(message)
            } else {
                groups.append([message])
            }
        }

        // Keep the newest groups that fit, and go on until every call in `callIds` is kept.
        var missing = callIds.intersection(messages.compactMap { ($0 as? ToolMessage)?.toolCallId })
        var kept: [[any Message]] = []
        var count = 0
        for group in groups.reversed() {
            let fits = count + group.count <= maxLength
            guard fits || !missing.isEmpty || (kept.isEmpty && maxLength > 0) else { break }
            kept.insert(group, at: 0)
            count += group.count
            missing.subtract(group.compactMap { ($0 as? ToolMessage)?.toolCallId })
        }

        let trimmed = kept.flatMap { $0 }
        threadHistories[threadId] = systemMessage.map { [$0] + trimmed } ?? trimmed
    }

    /// Clears conversation history for one or all threads.
    ///
    /// - Parameter threadId: The thread ID to clear, or `nil` to clear all threads
    ///
    /// ## Example
    ///
    /// ```swift
    /// // Clear specific thread
    /// await manager.clear(threadId: "chat-1")
    ///
    /// // Clear all threads
    /// await manager.clear(threadId: nil)
    /// ```
    public func clear(threadId: String? = nil) {
        if let threadId = threadId {
            threadHistories.removeValue(forKey: threadId)
            threadClears[threadId, default: 0] += 1
        } else {
            threadHistories.removeAll()
            allClears += 1
        }
    }

    /// Returns the number of messages in a thread's history.
    ///
    /// - Parameter threadId: The thread identifier
    /// - Returns: Number of messages, or 0 if thread doesn't exist
    public func count(for threadId: String) -> Int {
        threadHistories[threadId]?.count ?? 0
    }

    /// Returns all active thread IDs.
    ///
    /// - Returns: Array of thread IDs that have conversation history
    public func allThreadIds() -> [String] {
        Array(threadHistories.keys)
    }
}
