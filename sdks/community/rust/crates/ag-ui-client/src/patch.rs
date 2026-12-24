//! JSON Patches from the server, applied within a per-run copy budget and a
//! limit on how deep they may nest the state.

use crate::core::JsonValue;
use json_patch::PatchOperation;
use json_patch::jsonptr::{Pointer, PointerBuf};
use thiserror::Error;

/// Most JSON values (objects, arrays and scalars alike, each copied value
/// itself included) that the copy operations of a run's server patches may
/// write in all.
///
/// A copy writes a clone of its source, so copying the root into a new member
/// doubles the document: about 30 such operations, 1.2 KB of STATE_DELTA,
/// would build billions of values and exhaust memory. The other operations
/// write at most what the patch itself holds, so only copies are counted.
pub(crate) const MAX_COPIED_JSON_VALUES_PER_RUN: usize = 1_000_000;

/// Most bytes that the copy operations of a run's server patches may write in
/// all (16 MiB), measured as the estimated size of each copied value
/// serialized as JSON (see `copy_cost_up_to`).
///
/// The value budget alone does not bound memory: a copy of one long string
/// is a single value, so 20 copies of a 1 MB string, under 1 KB of
/// STATE_DELTA, would write 20 MB. This budget starts over under the same rule
/// as `MAX_COPIED_JSON_VALUES_PER_RUN`: only when the client starts a run.
pub(crate) const MAX_COPY_BYTES: usize = 16_777_216;

/// Deepest nesting of the state that a server's patches may build: 0 for a
/// scalar, 1 for a container that holds only scalars, and so on. The same
/// limit as the C++ SDK's `kMaxJsonDepthLimit`.
///
/// serde_json also stops at 128 levels when it parses, but it counts the
/// containers around the state too: a state this deep, sent again inside an
/// event, is deeper than serde_json parses. This limit bounds the recursion
/// below; it does not make the state safe to re-parse.
///
/// Cloning, serializing, deserializing and dropping a JSON value recurse once
/// per level. Without this limit, a dozen copies (8.6 KB of STATE_DELTA)
/// nest the state 4,096 levels deep, and those walks overflow the stack: the
/// process aborts, which no caller can catch.
pub(crate) const MAX_STATE_DEPTH: usize = 128;

/// What the copy operations of a run may still write. A run's event handler
/// starts with a full budget, and no server event refills it.
#[derive(Debug, Clone)]
pub(crate) struct CopyBudget {
    remaining_values: usize,
    remaining_bytes: usize,
}

/// Which part of the copy budget a copy would go past.
enum CopyLimit {
    Values,
    Bytes,
}

impl CopyBudget {
    /// A full budget, for a new run.
    pub(crate) fn new() -> Self {
        Self {
            remaining_values: MAX_COPIED_JSON_VALUES_PER_RUN,
            remaining_bytes: MAX_COPY_BYTES,
        }
    }

    /// Takes what a copy of `source` writes from the budget if it fits in
    /// both parts. If it does not, nothing is taken.
    fn take_copy_of(&mut self, source: &JsonValue) -> Result<(), CopyLimit> {
        let values = count_values_up_to(source, self.remaining_values).ok_or(CopyLimit::Values)?;
        let bytes = copy_cost_up_to(source, self.remaining_bytes).ok_or(CopyLimit::Bytes)?;
        self.remaining_values -= values;
        self.remaining_bytes -= bytes;
        Ok(())
    }
}

/// Why a server patch was not applied.
#[derive(Debug, Error)]
pub(crate) enum PatchError {
    /// An operation failed, as `json_patch::patch` reports it.
    #[error(transparent)]
    Operation(#[from] json_patch::PatchError),

    /// A copy would have taken the run past its copy budget.
    #[error(
        "operation '/{operation}' failed at path '{path}': the copy would take the run past its copy budget of {budget} JSON values",
        budget = MAX_COPIED_JSON_VALUES_PER_RUN
    )]
    CopyBudget { operation: usize, path: PointerBuf },

    /// A copy would have taken the run past its copy size budget. The message
    /// names only the limit, and nothing from the state or the patch.
    #[error("operation '/{operation}' failed: JSON Patch copy size budget exceeded")]
    CopySizeBudget { operation: usize },

    /// An operation would have nested the state deeper than `MAX_STATE_DEPTH`.
    #[error(
        "operation '/{operation}' failed: JSON Patch result exceeds the maximum JSON nesting depth of {MAX_STATE_DEPTH}"
    )]
    TooDeep { operation: usize },
}

/// Applies a server patch to `document` one operation at a time and returns
/// the result. Before each operation that writes a value, the depth that it
/// would nest the document to is checked, and before each copy, what it
/// writes is taken from `budget`: an operation past either limit fails the
/// patch before it is applied. Any other failure is the error that
/// `json_patch::patch` gives for the whole patch.
///
/// `document` is the caller's working value: on failure it is dropped, so the
/// value that the caller keeps is unchanged. What the copies before a failure
/// took from the budget stays taken.
pub(crate) fn apply(
    mut document: JsonValue,
    patch: &[PatchOperation],
    budget: &mut CopyBudget,
) -> Result<JsonValue, PatchError> {
    for (index, operation) in patch.iter().enumerate() {
        check(&document, operation, budget, index)?;
        if let Err(mut error) = json_patch::patch(&mut document, std::slice::from_ref(operation)) {
            // Applied alone, the operation is number 0: report its index in
            // the whole patch, as json_patch does.
            error.operation = index;
            return Err(error.into());
        }
    }
    Ok(document)
}

/// Checks operation number `index` of a patch against the depth limit and,
/// for a copy, takes what it writes from `budget`. A missing source is left to
/// json_patch, which reports it as before.
fn check(
    document: &JsonValue,
    operation: &PatchOperation,
    budget: &mut CopyBudget,
    index: usize,
) -> Result<(), PatchError> {
    let too_deep = || PatchError::TooDeep { operation: index };
    let (path, written) = match operation {
        PatchOperation::Add(add) => (&add.path, Some(&add.value)),
        PatchOperation::Replace(replace) => (&replace.path, Some(&replace.value)),
        PatchOperation::Move(moving) => (&moving.path, document.pointer(moving.from.as_str())),
        PatchOperation::Copy(copy) => (&copy.path, document.pointer(copy.from.as_str())),
        PatchOperation::Remove(_) | PatchOperation::Test(_) => return Ok(()),
    };
    // Each token of the path is a container above the written value.
    let above = levels_above(path);
    if above > MAX_STATE_DEPTH {
        return Err(too_deep());
    }
    if let PatchOperation::Copy(copy) = operation
        && let Some(source) = written
    {
        // Taken first: it bounds the walk below by what the budget had left.
        budget.take_copy_of(source).map_err(|limit| match limit {
            CopyLimit::Values => PatchError::CopyBudget {
                operation: index,
                path: copy.path.clone(),
            },
            CopyLimit::Bytes => PatchError::CopySizeBudget { operation: index },
        })?;
    }
    match written {
        Some(value) if nests_deeper_than(value, MAX_STATE_DEPTH - above) => Err(too_deep()),
        _ => Ok(()),
    }
}

/// The number of containers above a value written at `path`: one per token.
fn levels_above(path: &Pointer) -> usize {
    path.tokens().count()
}

/// The number of JSON values in `value` (itself and every value inside it) if
/// it is at most `limit`, and `None` if it is more. The walk keeps its own
/// stack, so no depth of nesting can overflow the call stack, and it stops as
/// soon as the count is sure to pass `limit`: it takes at most `limit + 1`
/// steps, and its stack holds at most `limit` values, however large `value` is.
fn count_values_up_to(value: &JsonValue, limit: usize) -> Option<usize> {
    let mut counted = 0;
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        counted += 1;
        let children = match value {
            JsonValue::Array(items) => items.len(),
            JsonValue::Object(members) => members.len(),
            _ => 0,
        };
        // Each value still to visit counts at least one more.
        if counted + pending.len() + children > limit {
            return None;
        }
        match value {
            JsonValue::Array(items) => pending.extend(items),
            JsonValue::Object(members) => pending.extend(members.values()),
            _ => {}
        }
    }
    Some(counted)
}

/// The estimated size of `value` serialized as JSON, if it is at most `limit`,
/// and `None` if it is more:
/// - a string: its UTF-8 length + 2;
/// - a number: the length of its JSON text, and at least 8. With serde_json's
///   `arbitrary_precision` feature, which any crate in an application's build
///   can turn on, a number keeps all its digits and can be megabytes long;
/// - true, false and null: 4;
/// - an array: 2 + 1 per element + the size of each element;
/// - an object: 2 + for each member, the UTF-8 length of its key + 3 + the
///   size of its value.
///
/// Like `count_values_up_to`, the walk keeps its own stack and stops as soon
/// as the running size passes `limit`. Every value costs at least 4, so it
/// takes at most about `limit / 4` steps, however large `value` is.
fn copy_cost_up_to(value: &JsonValue, limit: usize) -> Option<usize> {
    let mut cost: usize = 0;
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            JsonValue::String(text) => cost = cost.saturating_add(text.len() + 2),
            JsonValue::Number(number) => {
                cost = cost.saturating_add(number.to_string().len().max(8));
            }
            JsonValue::Bool(_) | JsonValue::Null => cost += 4,
            JsonValue::Array(items) => {
                cost = cost.saturating_add(2 + items.len());
                if cost > limit {
                    return None;
                }
                pending.extend(items);
            }
            JsonValue::Object(members) => {
                cost += 2;
                for (key, member) in members {
                    cost = cost.saturating_add(key.len() + 3);
                    if cost > limit {
                        return None;
                    }
                    pending.push(member);
                }
            }
        }
        if cost > limit {
            return None;
        }
    }
    Some(cost)
}

/// Whether `value` is nested more than `limit` levels deep: 0 for a scalar, 1
/// for a container that holds only scalars, and so on. The walk keeps its own
/// stack and stops at the first container past `limit`.
fn nests_deeper_than(value: &JsonValue, limit: usize) -> bool {
    // Each value, with the number of containers above it in `value`.
    let mut pending = vec![(value, 0)];
    while let Some((value, above)) = pending.pop() {
        let level = above + 1;
        match value {
            JsonValue::Array(items) => {
                if level > limit {
                    return true;
                }
                pending.extend(items.iter().map(|item| (item, level)));
            }
            JsonValue::Object(members) => {
                if level > limit {
                    return true;
                }
                pending.extend(members.values().map(|member| (member, level)));
            }
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn counts_values_up_to_the_limit() {
        // The object, the array, 1, the inner object, null and "x".
        let value = json!({"a": [1, {"b": null}], "c": "x"});
        assert_eq!(count_values_up_to(&value, 6), Some(6));
        assert_eq!(count_values_up_to(&value, 5), None);

        assert_eq!(count_values_up_to(&json!(7), 1), Some(1));
        assert_eq!(count_values_up_to(&json!(7), 0), None);
        assert_eq!(count_values_up_to(&json!(vec![0; 1000]), 10), None);
    }

    #[test]
    fn costs_copies_up_to_the_limit() {
        assert_eq!(copy_cost_up_to(&json!("xy"), 4), Some(4));
        // "é" is 2 bytes in UTF-8.
        assert_eq!(copy_cost_up_to(&json!("é"), 4), Some(4));
        assert_eq!(copy_cost_up_to(&json!(1.5), 8), Some(8));
        assert_eq!(copy_cost_up_to(&json!(null), 4), Some(4));
        assert_eq!(copy_cost_up_to(&json!(true), 4), Some(4));
        assert_eq!(copy_cost_up_to(&json!([]), 2), Some(2));
        assert_eq!(copy_cost_up_to(&json!({}), 2), Some(2));

        // Object 2, key "a" 1 + 3, array 2 + 4 elements + 8 + 4 + 4 + 4: 32.
        let value = json!({"a": [1, true, null, "xy"]});
        assert_eq!(copy_cost_up_to(&value, 32), Some(32));
        assert_eq!(copy_cost_up_to(&value, 31), None);

        // A long array stops before its elements are visited.
        assert_eq!(copy_cost_up_to(&json!(vec![0; 1000]), 100), None);
        assert_eq!(copy_cost_up_to(&json!(7), 0), None);
    }

    #[test]
    fn a_copy_past_either_budget_takes_nothing() {
        let mut budget = CopyBudget {
            remaining_values: 10,
            remaining_bytes: 10,
        };
        assert!(matches!(
            budget.take_copy_of(&json!("0123456789")),
            Err(CopyLimit::Bytes)
        ));
        assert!(matches!(
            budget.take_copy_of(&json!(vec![0; 20])),
            Err(CopyLimit::Values)
        ));
        assert_eq!((budget.remaining_values, budget.remaining_bytes), (10, 10));
        assert!(budget.take_copy_of(&json!("01234567")).is_ok());
        assert_eq!((budget.remaining_values, budget.remaining_bytes), (9, 0));
    }

    #[test]
    fn measures_nesting_depth_up_to_the_limit() {
        assert!(!nests_deeper_than(&json!(1), 0));
        assert!(nests_deeper_than(&json!({}), 0));
        assert!(!nests_deeper_than(&json!({}), 1));
        let value = json!({"a": [1, {"b": [null]}], "c": "x"});
        assert!(!nests_deeper_than(&value, 4));
        assert!(nests_deeper_than(&value, 3));
    }
}
