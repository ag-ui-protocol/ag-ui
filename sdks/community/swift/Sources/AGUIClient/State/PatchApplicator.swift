// Copyright (c) 2025 Perfect Aduh. MIT License. See LICENSE for details.

import AGUICore
import Foundation

/// Applies RFC 6902 JSON Patch operations to JSON documents.
///
/// PatchApplicator implements the JSON Patch specification (RFC 6902) for
/// applying incremental changes to JSON documents. It supports all standard
/// operations: add, remove, replace, move, copy, and test.
///
/// ## Usage
///
/// ```swift
/// let applicator = PatchApplicator()
///
/// let state = Data("{\"count\":5}".utf8)
/// let patch = Data("""
/// [{"op":"replace","path":"/count","value":10}]
/// """.utf8)
///
/// let newState = try applicator.apply(patch: patch, to: state)
/// ```
///
/// ## Supported Operations
///
/// - `add`: Adds a value to an object or inserts into an array
/// - `remove`: Removes a value from an object or array
/// - `replace`: Replaces a value
/// - `move`: Moves a value from one location to another
/// - `copy`: Copies a value from one location to another, within a
///   ``CopyBudget`` of JSON values and serialized bytes per run
/// - `test`: Tests that a value equals the specified value
///
/// ## Path Format (RFC 6901)
///
/// Paths use JSON Pointer format:
/// - `/foo` - Root-level field "foo"
/// - `/foo/bar` - Nested field "bar" in object "foo"
/// - `/items/0` - First element of array "items"
/// - `/items/-` - Append to array "items"
/// - `/a~0b` - Field "a~b" (~ encoded as ~0)
/// - `/a~1b` - Field "a/b" (/ encoded as ~1)
///
/// - SeeAlso: [RFC 6902 - JSON Patch](https://tools.ietf.org/html/rfc6902)
/// - SeeAlso: [RFC 6901 - JSON Pointer](https://tools.ietf.org/html/rfc6901)
public struct PatchApplicator: Sendable {
    /// Errors that can occur during patch application.
    public enum PatchError: Error, LocalizedError {
        case invalidJSON(String)
        case invalidPatch(String)
        case invalidOperation(String)
        case pathNotFound(String)
        case testFailed(String)
        /// A copy operation would take the copies of the run past `limit`
        /// JSON values. See ``CopyBudget``.
        case copyBudgetExceeded(limit: Int)
        /// A copy operation would take the copies of the run past
        /// ``CopyBudget/maxCopyBytes`` estimated serialized bytes. See
        /// ``CopyBudget``.
        case copySizeBudgetExceeded

        public var errorDescription: String? {
            switch self {
            case .invalidJSON(let message):
                return "Invalid JSON: \(message)"
            case .invalidPatch(let message):
                return "Invalid patch: \(message)"
            case .invalidOperation(let message):
                return "Invalid operation: \(message)"
            case .pathNotFound(let path):
                return "Path not found: \(path)"
            case .testFailed(let message):
                return "Test operation failed: \(message)"
            case .copyBudgetExceeded(let limit):
                return "Copy budget exceeded: the copy operations of this run would write more than "
                    + "\(limit) JSON values"
            case .copySizeBudgetExceeded:
                return "JSON Patch copy size budget exceeded"
            }
        }
    }

    /// The JSON values that the copy operations of one run may write.
    ///
    /// A copy writes a duplicate of its source. A value copied into itself,
    /// or two values copied into each other in turn, doubles with every copy
    /// while the patch grows by about 40 bytes, so 30 copies describe a
    /// document of billions of values. Swift collections share storage when
    /// copied, so memory does not grow at once, but serializing (which
    /// `apply` does to every result), comparing or walking the document then
    /// takes time and memory exponential in the number of copies.
    ///
    /// Each copy is charged the values it writes (objects, arrays and scalars,
    /// the copied value itself included, counted as written rather than as
    /// stored) before it is made. A copy that does not fit fails its patch
    /// with ``PatchError/copyBudgetExceeded(limit:)`` and uses up the budget,
    /// so every later copy of the run fails too.
    ///
    /// A value counts as 1 whatever its size, so each copy is also charged
    /// the estimated serialized size of the value it writes, against
    /// ``maxCopyBytes``. A copy that does not fit fails its patch with
    /// ``PatchError/copySizeBudgetExceeded`` and uses up the budget in the
    /// same way.
    ///
    /// Share one budget across every patch of a run. Start a new one only when
    /// the client starts a run, never on an event from the server, which can
    /// send RUN_STARTED at will.
    public struct CopyBudget: Sendable {
        /// The JSON values that the copies of one run may write in all.
        public static let limit = 1_000_000

        /// The estimated serialized bytes that the copies of one run may write
        /// in all (16 MiB). See ``copyCost(of:stoppingAfter:)`` for the
        /// estimate. It resets with the value limit, only when the client
        /// starts a run.
        public static let maxCopyBytes = 16_777_216

        /// The JSON values that the copies of this run may still write.
        private(set) var remaining = CopyBudget.limit

        /// The estimated serialized bytes that the copies of this run may
        /// still write.
        private(set) var remainingBytes = CopyBudget.maxCopyBytes

        /// Creates the budget of a new run.
        public init() {}

        /// Charges a copy of `value`, or throws when the copy does not fit.
        /// Call it before the copy is made.
        mutating func charge(forCopyOf value: Any) throws {
            let written = Self.valueCount(of: value, stoppingAfter: remaining)
            guard written <= remaining else {
                useUp()
                throw PatchError.copyBudgetExceeded(limit: Self.limit)
            }
            let bytes = Self.copyCost(of: value, stoppingAfter: remainingBytes)
            guard bytes <= remainingBytes else {
                useUp()
                throw PatchError.copySizeBudgetExceeded
            }
            remaining -= written
            remainingBytes -= bytes
        }

        /// Leaves nothing for the later copies of the run.
        private mutating func useUp() {
            remaining = 0
            remainingBytes = 0
        }

        /// The estimated serialized size of `value` in bytes, with shared
        /// storage counted each time it occurs:
        /// - a string: its UTF-8 length + 2;
        /// - a number: 8;
        /// - true, false and null: 4;
        /// - an array: 2 + the cost of each element + 1 per element;
        /// - an object: 2 + the UTF-8 length of each key + 3 + the cost of
        ///   its value, per member.
        ///
        /// The walk stops once the cost passes `limit` and then returns a
        /// number past it, so it never walks a huge value fully. It keeps its
        /// own stack, so any depth is safe.
        static func copyCost(of value: Any, stoppingAfter limit: Int) -> Int {
            var cost = 0
            var pending: [Any] = [value]
            while cost <= limit, let node = pending.popLast() {
                if let object = node as? [String: Any] {
                    cost += 2
                    for (key, member) in object {
                        cost += key.utf8.count + 3
                        if cost > limit {
                            return cost
                        }
                        pending.append(member)
                    }
                } else if let array = node as? [Any] {
                    cost += 2 + array.count
                    if cost <= limit {
                        pending.append(contentsOf: array)
                    }
                } else if let string = node as? String {
                    cost += string.utf8.count + 2
                } else if node is NSNull || isJSONBoolean(node) {
                    cost += 4
                } else {
                    cost += 8
                }
            }
            return cost
        }

        /// The number of JSON values in `value`, itself included, with shared
        /// storage counted each time it occurs. The walk stops once the count
        /// passes `limit` and then returns a number past it, so it visits at
        /// most `limit + 1` values however large the value is. It keeps its
        /// own stack, so any depth is safe.
        static func valueCount(of value: Any, stoppingAfter limit: Int) -> Int {
            var count = 1
            var pending: [Any] = [value]
            while count <= limit, let node = pending.popLast() {
                if let object = node as? [String: Any] {
                    count += object.count
                    if count <= limit {
                        pending.append(contentsOf: object.values)
                    }
                } else if let array = node as? [Any] {
                    count += array.count
                    if count <= limit {
                        pending.append(contentsOf: array)
                    }
                }
            }
            return count
        }
    }

    /// Patch operation decoded from JSON.
    private struct PatchOperation: Decodable {
        let op: String
        let path: String
        let value: AnyCodable?
        let from: String?

        enum CodingKeys: String, CodingKey {
            case op, path, value, from
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            op = try container.decode(String.self, forKey: .op)
            path = try container.decode(String.self, forKey: .path)

            // Use contains check to distinguish between missing field (nil) and explicit null (NSNull)
            if container.contains(.value) {
                value = try container.decode(AnyCodable.self, forKey: .value)
            } else {
                value = nil
            }

            from = try container.decodeIfPresent(String.self, forKey: .from)
        }
    }

    public init() {}

    /// Applies JSON Patch operations to a JSON document.
    ///
    /// The copy operations of the patch get a ``CopyBudget`` of their own. To
    /// bound the copies of all the patches of a run, pass one budget to
    /// ``apply(patch:to:copyBudget:)`` instead.
    ///
    /// - Parameters:
    ///   - patch: JSON Patch document (array of operations)
    ///   - state: Current JSON document
    /// - Returns: Updated JSON document
    /// - Throws: `PatchError` if patch is invalid or cannot be applied
    public func apply(patch: Data, to state: Data) throws -> Data {
        var copyBudget = CopyBudget()
        return try apply(patch: patch, to: state, copyBudget: &copyBudget)
    }

    /// Applies JSON Patch operations to a JSON document, charging its copy
    /// operations to the budget of the current run.
    ///
    /// Pass the same budget for every patch of a run. When the patch fails,
    /// what its copies were charged before the failure stays charged.
    ///
    /// - Parameters:
    ///   - patch: JSON Patch document (array of operations)
    ///   - state: Current JSON document
    ///   - copyBudget: The copy budget of the current run
    /// - Returns: Updated JSON document
    /// - Throws: `PatchError` if patch is invalid or cannot be applied, and
    ///   `PatchError.copyBudgetExceeded` or `PatchError.copySizeBudgetExceeded`
    ///   if a copy does not fit in `copyBudget`
    public func apply(patch: Data, to state: Data, copyBudget: inout CopyBudget) throws -> Data {
        // Parse state JSON
        guard let stateObject = try? JSONSerialization.jsonObject(with: state) else {
            throw PatchError.invalidJSON("Unable to parse state JSON")
        }

        // Parse patch operations
        let operations: [PatchOperation]
        do {
            operations = try JSONDecoder().decode([PatchOperation].self, from: patch)
        } catch {
            throw PatchError.invalidPatch("Unable to parse patch JSON: \(error.localizedDescription)")
        }

        // Apply operations sequentially
        var mutableState = stateObject

        for operation in operations {
            mutableState = try applyOperation(operation, to: mutableState, copyBudget: &copyBudget)
        }

        // Serialize back to JSON
        do {
            return try JSONSerialization.data(withJSONObject: mutableState)
        } catch {
            throw PatchError.invalidJSON("Unable to serialize result: \(error.localizedDescription)")
        }
    }

    // MARK: - Operation Application

    private func applyOperation(
        _ operation: PatchOperation,
        to state: Any,
        copyBudget: inout CopyBudget
    ) throws -> Any {
        switch operation.op {
        case "add":
            guard let wrapper = operation.value else {
                throw PatchError.invalidOperation("add operation missing value")
            }
            return try applyAdd(path: operation.path, value: wrapper.value, to: state)

        case "remove":
            return try applyRemove(path: operation.path, from: state)

        case "replace":
            guard let wrapper = operation.value else {
                throw PatchError.invalidOperation("replace operation missing value")
            }
            return try applyReplace(path: operation.path, value: wrapper.value, to: state)

        case "move":
            guard let from = operation.from else {
                throw PatchError.invalidOperation("move operation missing from")
            }
            return try applyMove(from: from, to: operation.path, in: state)

        case "copy":
            guard let from = operation.from else {
                throw PatchError.invalidOperation("copy operation missing from")
            }
            return try applyCopy(from: from, to: operation.path, in: state, copyBudget: &copyBudget)

        case "test":
            guard let wrapper = operation.value else {
                throw PatchError.invalidOperation("test operation missing value")
            }
            return try applyTest(path: operation.path, value: wrapper.value, to: state)

        default:
            throw PatchError.invalidOperation("Unknown operation: \(operation.op)")
        }
    }

    // MARK: - Individual Operations

    private func applyAdd(path: String, value: Any, to state: Any) throws -> Any {
        let tokens = try parsePath(path)

        // Special case: root path replacement
        if tokens.isEmpty {
            return value
        }

        var current = state
        let lastToken = tokens.last!
        let parentTokens = tokens.dropLast()

        // Navigate to parent
        if !parentTokens.isEmpty {
            current = try navigate(to: Array(parentTokens), in: current)
        }

        // Add to parent
        if var dict = current as? [String: Any] {
            dict[lastToken] = value
            return try updateParent(state, at: Array(parentTokens), with: dict)
        } else if var array = current as? [Any] {
            if lastToken == "-" {
                array.append(value)
            } else if let index = Int(lastToken) {
                guard index >= 0 && index <= array.count else {
                    throw PatchError.pathNotFound("Array index out of bounds: \(index)")
                }
                array.insert(value, at: index)
            } else {
                throw PatchError.invalidOperation("Invalid array index: \(lastToken)")
            }
            return try updateParent(state, at: Array(parentTokens), with: array)
        } else {
            throw PatchError.invalidOperation("Cannot add to non-object/non-array")
        }
    }

    private func applyRemove(path: String, from state: Any) throws -> Any {
        let tokens = try parsePath(path)
        guard !tokens.isEmpty else {
            throw PatchError.invalidOperation("Cannot remove root")
        }

        var current = state
        let lastToken = tokens.last!
        let parentTokens = tokens.dropLast()

        // Navigate to parent
        if !parentTokens.isEmpty {
            current = try navigate(to: Array(parentTokens), in: current)
        }

        // Remove from parent
        if var dict = current as? [String: Any] {
            guard dict[lastToken] != nil else {
                throw PatchError.pathNotFound(path)
            }
            dict.removeValue(forKey: lastToken)
            return try updateParent(state, at: Array(parentTokens), with: dict)
        } else if var array = current as? [Any] {
            guard let index = Int(lastToken), index >= 0 && index < array.count else {
                throw PatchError.pathNotFound(path)
            }
            array.remove(at: index)
            return try updateParent(state, at: Array(parentTokens), with: array)
        } else {
            throw PatchError.invalidOperation("Cannot remove from non-object/non-array")
        }
    }

    private func applyReplace(path: String, value: Any, to state: Any) throws -> Any {
        let tokens = try parsePath(path)
        guard !tokens.isEmpty else {
            return value  // Replace root
        }

        var current = state
        let lastToken = tokens.last!
        let parentTokens = tokens.dropLast()

        // Navigate to parent
        if !parentTokens.isEmpty {
            current = try navigate(to: Array(parentTokens), in: current)
        }

        // Replace in parent
        if var dict = current as? [String: Any] {
            guard dict[lastToken] != nil else {
                throw PatchError.pathNotFound(path)
            }
            dict[lastToken] = value
            return try updateParent(state, at: Array(parentTokens), with: dict)
        } else if var array = current as? [Any] {
            guard let index = Int(lastToken), index >= 0 && index < array.count else {
                throw PatchError.pathNotFound(path)
            }
            array[index] = value
            return try updateParent(state, at: Array(parentTokens), with: array)
        } else {
            throw PatchError.invalidOperation("Cannot replace in non-object/non-array")
        }
    }

    private func applyMove(from: String, to: String, in state: Any) throws -> Any {
        // Get value at 'from' path
        let value = try getValue(at: from, in: state)

        // Remove from 'from' path
        var intermediate = try applyRemove(path: from, from: state)

        // Add to 'to' path
        return try applyAdd(path: to, value: value, to: intermediate)
    }

    private func applyCopy(from: String, to: String, in state: Any, copyBudget: inout CopyBudget) throws -> Any {
        // Get value at 'from' path
        let value = try getValue(at: from, in: state)

        // Charged before the copy is made, so that copies cannot double the
        // document without bound (see CopyBudget).
        try copyBudget.charge(forCopyOf: value)

        // Add to 'to' path
        return try applyAdd(path: to, value: value, to: state)
    }

    private func applyTest(path: String, value: Any, to state: Any) throws -> Any {
        let actualValue = try getValue(at: path, in: state)

        // Compare values
        guard areEqual(actualValue, value) else {
            throw PatchError.testFailed("Value at \(path) does not match expected value")
        }

        return state  // Test doesn't modify state
    }

    // MARK: - Helper Methods

    private func parsePath(_ path: String) throws -> [String] {
        guard path.hasPrefix("/") else {
            throw PatchError.invalidOperation("Path must start with /: \(path)")
        }

        // Per RFC 6901: "/" means the empty-string key "". Root is represented by "".
        if path == "/" {
            return [""]
        }

        return path.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map { token in
            let decoded = String(token)
                .replacingOccurrences(of: "~1", with: "/")
                .replacingOccurrences(of: "~0", with: "~")
            return decoded
        }
    }

    private func navigate(to tokens: [String], in state: Any) throws -> Any {
        var current = state

        for token in tokens {
            if let dict = current as? [String: Any] {
                guard let next = dict[token] else {
                    throw PatchError.pathNotFound("/\(tokens.joined(separator: "/"))")
                }
                current = next
            } else if let array = current as? [Any] {
                guard let index = Int(token), index >= 0 && index < array.count else {
                    throw PatchError.pathNotFound("/\(tokens.joined(separator: "/"))")
                }
                current = array[index]
            } else {
                throw PatchError.pathNotFound("/\(tokens.joined(separator: "/"))")
            }
        }

        return current
    }

    private func getValue(at path: String, in state: Any) throws -> Any {
        let tokens = try parsePath(path)

        if tokens.isEmpty {
            return state
        }

        return try navigate(to: tokens, in: state)
    }

    private func updateParent(_ state: Any, at tokens: [String], with value: Any) throws -> Any {
        if tokens.isEmpty {
            return value
        }

        var current = state
        var components: [(Any, String)] = []

        // Navigate and collect components
        for token in tokens {
            components.append((current, token))

            if let dict = current as? [String: Any] {
                guard let next = dict[token] else {
                    throw PatchError.pathNotFound("/\(tokens.joined(separator: "/"))")
                }
                current = next
            } else if let array = current as? [Any] {
                guard let index = Int(token), index >= 0 && index < array.count else {
                    throw PatchError.pathNotFound("/\(tokens.joined(separator: "/"))")
                }
                current = array[index]
            }
        }

        // Rebuild from bottom up
        var updated = value

        for (parent, token) in components.reversed() {
            if var dict = parent as? [String: Any] {
                dict[token] = updated
                updated = dict
            } else if var array = parent as? [Any] {
                guard let index = Int(token), index >= 0 && index < array.count else {
                    throw PatchError.pathNotFound("/\(tokens.joined(separator: "/"))")
                }
                array[index] = updated
                updated = array
            }
        }

        return updated
    }

    private func areEqual(_ lhs: Any, _ rhs: Any) -> Bool {
        // Handle NSNull
        if lhs is NSNull && rhs is NSNull {
            return true
        }

        // Compare dictionaries
        if let lhsDict = lhs as? [String: Any], let rhsDict = rhs as? [String: Any] {
            guard lhsDict.count == rhsDict.count else { return false }
            for (key, value) in lhsDict {
                guard let rhsValue = rhsDict[key], areEqual(value, rhsValue) else {
                    return false
                }
            }
            return true
        }

        // Compare arrays
        if let lhsArray = lhs as? [Any], let rhsArray = rhs as? [Any] {
            guard lhsArray.count == rhsArray.count else { return false }
            for (lhsElement, rhsElement) in zip(lhsArray, rhsArray) {
                guard areEqual(lhsElement, rhsElement) else {
                    return false
                }
            }
            return true
        }

        // Compare primitives using NSObject comparison
        if let lhsObj = lhs as? NSObject, let rhsObj = rhs as? NSObject {
            return lhsObj == rhsObj
        }

        return false
    }
}

// MARK: - AnyCodable

/// Type-erased Codable wrapper for decoding arbitrary JSON values.
private struct AnyCodable: Codable {
    let value: Any

    init(_ value: Any) {
        self.value = value
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()

        if container.decodeNil() {
            value = NSNull()
        } else if let bool = try? container.decode(Bool.self) {
            value = bool
        } else if let int = try? container.decode(Int.self) {
            value = int
        } else if let double = try? container.decode(Double.self) {
            value = double
        } else if let string = try? container.decode(String.self) {
            value = string
        } else if let array = try? container.decode([AnyCodable].self) {
            value = array.map { $0.value }
        } else if let dict = try? container.decode([String: AnyCodable].self) {
            value = dict.mapValues { $0.value }
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unable to decode value"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()

        if value is NSNull {
            try container.encodeNil()
        } else if isJSONBoolean(value), let bool = value as? Bool {
            // isJSONBoolean guards against __NSCFNumber(0/1) bridging as Bool
            // via NSNumber's -boolValue, which would corrupt integer patch values.
            try container.encode(bool)
        } else if let int = value as? Int {
            try container.encode(int)
        } else if let double = value as? Double {
            try container.encode(double)
        } else if let string = value as? String {
            try container.encode(string)
        } else if let array = value as? [Any] {
            try container.encode(array.map { AnyCodable($0) })
        } else if let dict = value as? [String: Any] {
            try container.encode(dict.mapValues { AnyCodable($0) })
        } else {
            throw EncodingError.invalidValue(
                value,
                EncodingError.Context(codingPath: container.codingPath, debugDescription: "Unable to encode value")
            )
        }
    }
}
