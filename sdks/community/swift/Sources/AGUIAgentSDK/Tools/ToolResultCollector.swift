// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
import AGUITools
import Foundation

/// Response handler used by ``StatefulAgUiAgent``: instead of sending each tool result in its own
/// request, it keeps the results of a run so the agent can record them in the thread history and,
/// depending on ``ToolResultMode``, send them all in one follow-up run with the full history.
///
/// Results are keyed by run ID, so concurrent runs on the same agent don't mix.
actor ToolResultCollector: ToolResponseHandler {
    private var resultsByRun: [String: [ToolMessage]] = [:]

    func sendToolResponse(_ message: ToolMessage, threadId _: String?, runId: String?) async throws {
        resultsByRun[runId ?? "", default: []].append(message)
    }

    /// Returns and forgets the results collected for `runId`, in the order they arrived.
    func takeResults(runId: String) -> [ToolMessage] {
        resultsByRun.removeValue(forKey: runId) ?? []
    }
}
