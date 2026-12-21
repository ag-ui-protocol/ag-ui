//! JSON Patches from the server, applied within a per-run copy budget.

use crate::core::JsonValue;
use json_patch::PatchOperation;
use json_patch::jsonptr::PointerBuf;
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

/// What the copy operations of a run may still write. A run's event handler
/// starts with a full budget, and no server event refills it.
#[derive(Debug, Clone)]
pub(crate) struct CopyBudget {
    remaining: usize,
}

impl CopyBudget {
    /// A full budget, for a new run.
    pub(crate) fn new() -> Self {
        Self {
            remaining: MAX_COPIED_JSON_VALUES_PER_RUN,
        }
    }

    /// Takes what a copy of `source` writes from the budget if it fits, and
    /// returns whether it did.
    fn take_copy_of(&mut self, source: &JsonValue) -> bool {
        match count_values_up_to(source, self.remaining) {
            Some(values) => {
                self.remaining -= values;
                true
            }
            None => false,
        }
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
}

/// Applies a server patch to `document` one operation at a time and returns
/// the result. Before each copy, what it writes is taken from `budget`; a copy
/// that does not fit fails the patch before anything is copied. Any other
/// failure is the error that `json_patch::patch` gives for the whole patch.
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
        // A missing source is left to json_patch, which reports it as before.
        if let PatchOperation::Copy(copy) = operation
            && let Some(source) = document.pointer(copy.from.as_str())
            && !budget.take_copy_of(source)
        {
            return Err(PatchError::CopyBudget {
                operation: index,
                path: copy.path.clone(),
            });
        }
        if let Err(mut error) = json_patch::patch(&mut document, std::slice::from_ref(operation)) {
            // Applied alone, the operation is number 0: report its index in
            // the whole patch, as json_patch does.
            error.operation = index;
            return Err(error.into());
        }
    }
    Ok(document)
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
}
