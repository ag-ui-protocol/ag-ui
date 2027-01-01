// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
import AGUITools
import Foundation

/// Response handler used by ``StatefulAgUiAgent``: instead of sending each tool result in its own
/// request, it keeps the results of a run so the agent can record them in the thread history and,
/// depending on ``ToolResultMode``, send them all in one follow-up run with the full history.
///
/// Results are keyed by run ID, so concurrent runs on the same agent don't mix. A run is collected
/// from ``begin(runId:)`` until ``takeResults(runId:)``; a result for any other run (for example a
/// tool that finishes after its run's stream failed) is dropped, so nothing is kept for a run
/// that has ended.
actor ToolResultCollector: ToolResponseHandler {
    private var resultsByRun: [String: [ToolMessage]] = [:]

    /// Whether no run is being collected.
    var isEmpty: Bool {
        resultsByRun.isEmpty
    }

    /// Starts collecting the results of run `runId`.
    func begin(runId: String) {
        resultsByRun[runId] = resultsByRun[runId] ?? []
    }

    func sendToolResponse(_ message: ToolMessage, threadId _: String?, runId: String?) async throws {
        guard let runId, resultsByRun[runId] != nil else { return }
        resultsByRun[runId, default: []].append(message)
    }

    /// The number of results collected so far for `runId`.
    func resultCount(runId: String) -> Int {
        resultsByRun[runId]?.count ?? 0
    }

    /// Returns the results collected for `runId`, in the order they arrived, and stops
    /// collecting that run unless `keepsCollecting` is set.
    func takeResults(runId: String, keepsCollecting: Bool = false) -> [ToolMessage] {
        guard let results = resultsByRun.removeValue(forKey: runId) else { return [] }
        if keepsCollecting {
            resultsByRun[runId] = []
        }
        return results
    }
}
