//! The copy operations of the JSON Patches that a server sends in STATE_DELTA
//! events may write 1,000,000 JSON values per run in all. A copy writes a
//! clone of its source, so copying the root into a new member doubles the
//! state: without the budget, a delta of about 30 such copies (1.2 KB) builds
//! billions of values. The patches below stay near the budget, so that a
//! client without it builds a few million values at most.
//!
//! The copies of a run may also write at most 16 MiB (MAX_COPY_BYTES), as
//! estimated serialized JSON: a value count alone lets a few copies of one
//! long string write gigabytes.

mod common;

use ag_ui_client::agent::{AgentError, RunAgentResult};
use ag_ui_client::core::JsonValue;
use common::{
    ScriptedAgent, StateWatcher, client_run, copy, expect_patch_error, json_values, server_run,
};
use serde_json::json;

/// Why a delta whose copies go past the budget fails. The budget is written
/// out, so a changed budget fails here.
const PAST_THE_BUDGET: &str =
    "the copy would take the run past its copy budget of 1000000 JSON values";

/// Why a delta whose copies go past the size budget fails.
const PAST_THE_SIZE_BUDGET: &str = "JSON Patch copy size budget exceeded";

/// 16 MiB, written out, so a changed budget fails here.
const MAX_COPY_BYTES: usize = 16_777_216;

/// Checks that a run failed at the copy at index `operation` of a delta, which
/// writes to `path`, because it would have gone past the copy budget.
fn expect_past_the_budget(
    result: Result<RunAgentResult<JsonValue>, AgentError>,
    operation: usize,
    path: &str,
) {
    expect_patch_error(
        result,
        &format!("operation '/{operation}' failed at path '{path}': {PAST_THE_BUDGET}"),
    );
}

/// Checks that a run failed at the copy at index `operation` of a delta
/// because it would have gone past the copy size budget.
fn expect_past_the_size_budget(
    result: Result<RunAgentResult<JsonValue>, AgentError>,
    operation: usize,
) {
    expect_patch_error(
        result,
        &format!("operation '/{operation}' failed: {PAST_THE_SIZE_BUDGET}"),
    );
}

/// Each copy of the root ("from": "") into a new member doubles the state. From
/// an empty object, 19 copies write 524,287 values and the 20th would write
/// 524,288 more, past the budget: the delta fails there. Without the budget,
/// the 21 copies (under 1 KB) build 2,097,152 values.
#[tokio::test]
async fn root_copies_fail_at_the_copy_budget() {
    let seed = json!({});
    let doubling = (1..=21).map(|i| copy("", &format!("/copy{i}"))).collect();
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![doubling])]);
    let watcher = StateWatcher::default();

    expect_past_the_budget(client_run(&agent, &watcher).await, 19, "/copy20");
    watcher.expect_state(&seed);
}

/// No copy here copies an ancestor of its path, and each writes a new member:
/// "/a" goes into "/c", then "/c" into "/a", so both grow like Fibonacci
/// numbers. 14 copies write 988,581 values and the 15th would write 611,597
/// more. Without the budget, the 16 copies build 2,590,766 values.
#[tokio::test]
async fn alternating_copies_fail_at_the_copy_budget() {
    let seed = json!({"a": {"counts": vec![0; 1000]}, "c": {}});
    let alternating = (1..=8)
        .flat_map(|k| {
            [
                copy("/a", &format!("/c/d_{k}")),
                copy("/c", &format!("/a/e_{k}")),
            ]
        })
        .collect();
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![alternating])]);
    let watcher = StateWatcher::default();

    expect_past_the_budget(client_run(&agent, &watcher).await, 14, "/c/d_8");
    watcher.expect_state(&seed);
}

#[tokio::test]
async fn a_small_copy_is_applied() {
    let draft = json!({"title": "Plan", "steps": ["research", "write"]});
    let agent = ScriptedAgent::new(vec![server_run(
        1,
        &json!({"draft": draft}),
        vec![vec![copy("/draft", "/published")]],
    )]);

    let result = client_run(&agent, &StateWatcher::default())
        .await
        .expect("the run succeeds");

    assert_eq!(
        result.new_state,
        json!({"draft": draft, "published": draft})
    );
}

/// "/a" holds 1,000 values: an array and 999 numbers. Two deltas of 500 copies
/// write exactly the budget, which is allowed. A third delta that copies one
/// number is past it, small as it is.
#[tokio::test]
async fn the_deltas_of_a_run_share_one_copy_budget() {
    let seed = json!({"a": vec![0; 999]});
    let five_hundred_copies = vec![copy("/a", "/b"); 500];
    let agent = ScriptedAgent::new(vec![server_run(
        1,
        &seed,
        vec![
            five_hundred_copies.clone(),
            five_hundred_copies,
            vec![copy("/a/0", "/c")],
        ],
    )]);
    let watcher = StateWatcher::default();

    expect_past_the_budget(client_run(&agent, &watcher).await, 0, "/c");
    // The first two deltas stay applied.
    watcher.expect_state(&json!({"a": vec![0; 999], "b": vec![0; 999]}));
}

/// Each server run below copies "/a", 1,001 values, 600 times: 600,600 values,
/// more than half the budget.
#[tokio::test]
async fn the_copy_budget_starts_over_only_when_the_client_starts_a_run() {
    let seed = json!({"a": vec![0; 1000]});
    let server_run = |run| server_run(run, &seed, vec![vec![copy("/a", "/b"); 600]]);
    let agent = ScriptedAgent::new(vec![
        // RUN_STARTED, which the server can send at will, does not start a
        // new budget: the second server run fails at its 400th copy.
        [server_run(1), server_run(2)].concat(),
        // A new client run does, after a run that used up its budget.
        server_run(3),
    ]);
    let watcher = StateWatcher::default();

    expect_past_the_budget(client_run(&agent, &watcher).await, 399, "/b");
    watcher.expect_state(&seed);

    let result = client_run(&agent, &watcher)
        .await
        .expect("a new client run has a new copy budget");
    assert_eq!(
        result.new_state,
        json!({"a": vec![0; 1000], "b": vec![0; 1000]})
    );
}

/// A string whose copy costs `bytes` of the size budget: its UTF-8 length
/// plus 2 for the quotes.
fn string_costing(bytes: usize) -> JsonValue {
    JsonValue::String("x".repeat(bytes - 2))
}

/// Copies of one long string write little against the value budget (one value
/// each) but much memory. "/s" costs 1,000,002 bytes: 16 copies fit in the
/// 16 MiB size budget, and the 17th does not. Without the size budget, the 20
/// copies (under 1 KB of delta) build a state of 21 MB.
#[tokio::test]
async fn copies_of_a_long_string_fail_at_the_copy_size_budget() {
    let seed = json!({"s": string_costing(1_000_002)});
    let copies = (0..20).map(|i| copy("/s", &format!("/c{i}"))).collect();
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![copies])]);
    let watcher = StateWatcher::default();

    expect_past_the_size_budget(client_run(&agent, &watcher).await, 16);
    watcher.expect_state(&seed);
}

/// With serde_json's `arbitrary_precision` feature, which any crate in an
/// application's build can turn on (this crate's dev-dependencies do, so the
/// tests always run with it), a number keeps all its digits. "/n" is a number
/// of 1 MiB of digits: 16 copies fit in the 16 MiB size budget, and the 17th
/// does not. Charged a flat 8 bytes each, the 20 copies (under 1 KB of delta)
/// would build a state of 21 MB.
#[tokio::test]
async fn copies_of_a_long_number_fail_at_the_copy_size_budget() {
    let digits = "1".repeat(MAX_COPY_BYTES / 16);
    let number: JsonValue = serde_json::from_str(&digits)
        .expect("serde_json's arbitrary_precision feature is on for the tests");
    let seed = json!({"n": number});
    let copies = (0..20).map(|i| copy("/n", &format!("/c{i}"))).collect();
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![copies])]);
    let watcher = StateWatcher::default();

    expect_past_the_size_budget(client_run(&agent, &watcher).await, 16);
    watcher.expect_state(&seed);
}

/// 16 copies of a string that costs 1/16 of the budget write exactly
/// MAX_COPY_BYTES, which is allowed. The next delta, in the same run, copies
/// one number (8 bytes) and is past it: the size budget carries over from one
/// event to the next.
#[tokio::test]
async fn the_deltas_of_a_run_share_one_copy_size_budget() {
    let s = string_costing(MAX_COPY_BYTES / 16);
    let seed = json!({"s": s, "n": 1});
    let copies: Vec<JsonValue> = (0..16).map(|i| copy("/s", &format!("/c{i}"))).collect();
    let agent = ScriptedAgent::new(vec![server_run(
        1,
        &seed,
        vec![copies, vec![copy("/n", "/m")]],
    )]);
    let watcher = StateWatcher::default();

    expect_past_the_size_budget(client_run(&agent, &watcher).await, 0);
    let mut expected = seed.clone();
    for i in 0..16 {
        expected[format!("c{i}")] = s.clone();
    }
    // The first delta, which wrote exactly the budget, stays applied.
    watcher.expect_state(&expected);
}

/// Each server run copies a string that costs 1/16 of the budget 10 times,
/// more than half of the size budget.
#[tokio::test]
async fn the_copy_size_budget_starts_over_only_when_the_client_starts_a_run() {
    let seed = json!({"s": string_costing(MAX_COPY_BYTES / 16)});
    let server_run = |run| {
        let copies = (0..10).map(|i| copy("/s", &format!("/c{i}"))).collect();
        server_run(run, &seed, vec![copies])
    };
    let agent = ScriptedAgent::new(vec![
        // A RUN_STARTED from the server does not start a new size budget:
        // the second server run fails at its 7th copy.
        [server_run(1), server_run(2)].concat(),
        // A new client run does.
        server_run(3),
    ]);
    let watcher = StateWatcher::default();

    expect_past_the_size_budget(client_run(&agent, &watcher).await, 6);
    watcher.expect_state(&seed);

    let result = client_run(&agent, &watcher)
        .await
        .expect("a new client run has a new copy size budget");
    assert_eq!(json_values(&result.new_state), 12);
}

/// Every other failure keeps the error of the json-patch crate, with the index
/// of the operation in the whole delta, and leaves the state unchanged.
#[tokio::test]
async fn other_patch_failures_keep_their_errors() {
    let seed = json!({"a": 1});
    let cases = [
        (
            vec![
                json!({"op": "add", "path": "/b", "value": 2}),
                json!({"op": "remove", "path": "/missing"}),
            ],
            "operation '/1' failed at path '/missing': path is invalid",
        ),
        (
            vec![copy("/missing", "/b")],
            "operation '/0' failed at path '/b': \"from\" path is invalid",
        ),
        (
            vec![
                copy("/a", "/b"),
                copy("/b", "/c"),
                json!({"op": "test", "path": "/c", "value": 2}),
            ],
            "operation '/2' failed at path '/c': value did not match",
        ),
    ];
    for (delta, error) in cases {
        let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![delta])]);
        let watcher = StateWatcher::default();

        expect_patch_error(client_run(&agent, &watcher).await, error);
        watcher.expect_state(&seed);
    }
}
