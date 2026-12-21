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
}

/// True for the patch failure that the copy size budget raises.
func isCopySizeBudgetFailure(_ error: Error) -> Bool {
    guard let patchError = error as? PatchApplicator.PatchError else { return false }
    return patchError.localizedDescription == "JSON Patch copy size budget exceeded"
}
