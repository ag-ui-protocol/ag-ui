//! The state that a server's STATE_DELTA patches build may be nested at most
//! 128 levels deep, the limit that the C++ SDK applies (kMaxJsonDepthLimit) and
//! that serde_json applies when it parses an event. Cloning, serializing and
//! dropping a JSON value recurse once per level, so without the limit a few
//! KB of copies nest the state thousands of levels deep and overflow the
//! stack: the process aborts, which no caller can catch.
//!
//! Depth counts as in the C++ SDK: 0 for a scalar, 1 for a container that
//! holds only scalars (or nothing), and so on.

mod common;

use ag_ui_client::core::JsonValue;
use common::{ScriptedAgent, StateWatcher, client_run, copy, expect_patch_error, server_run};
use serde_json::json;

/// The depth limit, written out, so a changed limit fails here.
const MAX_STATE_DEPTH: usize = 128;

/// Why a delta that would nest the state too deep fails, at operation `index`.
fn too_deep(index: usize) -> String {
    format!(
        "operation '/{index}' failed: JSON Patch result exceeds the maximum JSON nesting depth of {MAX_STATE_DEPTH}"
    )
}

/// `{"a": {"a": ... {}}}`: `depth` objects, nested `depth` levels deep.
fn chain(depth: usize) -> JsonValue {
    let mut value = json!({});
    for _ in 1..depth {
        value = json!({ "a": value });
    }
    value
}

/// A pointer of `tokens` "a" tokens.
fn a_path(tokens: usize) -> String {
    "/a".repeat(tokens)
}

/// Each copy puts "/a", a chain of c objects, under the innermost of them:
/// the chain then holds 2c objects. Twelve such copies (8.6 KB of delta)
/// nest the state 4,097 levels deep, and copy 6 is the first past the limit
/// (2 * 64 + 1 = 129 levels). Without the limit the run overflows the stack of
/// the tokio worker and the process aborts.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "RED: without a depth limit this aborts the test process with a stack overflow"]
async fn copies_that_double_the_depth_fail_at_the_depth_limit() {
    let seed = json!({"a": {}});
    let doubling = (0..12)
        .map(|i| copy("/a", &a_path((1 << i) + 1)))
        .collect();
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![doubling])]);
    let watcher = StateWatcher::default();

    // A worker thread, like the one an application runs the agent on.
    let result = tokio::spawn({
        let watcher = watcher.clone();
        async move { client_run(&agent, &watcher).await }
    })
    .await
    .expect("the run does not panic");

    expect_patch_error(result, &too_deep(6));
    watcher.expect_state(&seed);
}

/// The value of an "add" counts too: the first delta nests the state 102
/// levels deep; the second would add 100 more levels under its innermost
/// object.
#[tokio::test]
async fn an_add_fails_at_the_depth_limit() {
    let seed = json!({"a": {}});
    let add = |tokens| json!({"op": "add", "path": a_path(tokens), "value": chain(100)});
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![vec![add(2)], vec![add(102)]])]);
    let watcher = StateWatcher::default();

    expect_patch_error(client_run(&agent, &watcher).await, &too_deep(0));
    watcher.expect_state(&json!({"a": {"a": chain(100)}}));
}

/// "/a" is one level below the root, so a value of 127 levels fits there and
/// one of 128 does not.
#[tokio::test]
async fn a_replace_fails_at_the_depth_limit() {
    let seed = json!({"a": 1});
    let replace = |depth| json!({"op": "replace", "path": "/a", "value": chain(depth)});

    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![vec![replace(128)]])]);
    let watcher = StateWatcher::default();
    expect_patch_error(client_run(&agent, &watcher).await, &too_deep(0));
    watcher.expect_state(&seed);

    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![vec![replace(127)]])]);
    let result = client_run(&agent, &StateWatcher::default())
        .await
        .expect("a state nested exactly 128 levels deep is accepted");
    assert_eq!(result.new_state, json!({"a": chain(127)}));
}

/// A move can nest the state deeper too: "/b" (40 levels) moved under the
/// innermost object of "/a" (100 levels) would nest it 141 levels deep.
#[tokio::test]
async fn a_move_fails_at_the_depth_limit() {
    let seed = json!({"a": chain(100), "b": chain(40)});
    let moving = json!({"op": "move", "from": "/b", "path": format!("{}/b", a_path(100))});
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![vec![moving]])]);
    let watcher = StateWatcher::default();

    expect_patch_error(client_run(&agent, &watcher).await, &too_deep(0));
    watcher.expect_state(&seed);
}

/// A path of more tokens than the limit is refused before it is resolved.
#[tokio::test]
async fn a_path_longer_than_the_depth_limit_fails() {
    let seed = json!({"a": 1});
    let add = json!({"op": "add", "path": a_path(MAX_STATE_DEPTH + 1), "value": 1});
    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![vec![add]])]);
    let watcher = StateWatcher::default();

    expect_patch_error(client_run(&agent, &watcher).await, &too_deep(0));
    watcher.expect_state(&seed);
}

/// "/a" is a chain of 64 objects, so the state is 65 levels deep. Its inner
/// chain "/a/a" (63 levels) copied under the innermost object (65 tokens)
/// nests the state exactly 128 levels deep, which is accepted; "/a" itself
/// would nest it 129 levels deep.
///
/// The accepted run builds, clones, serializes and drops a state at the limit
/// on a tokio worker thread, with its default stack.
#[tokio::test(flavor = "multi_thread")]
async fn copies_up_to_the_depth_limit_are_applied() {
    let seed = json!({"a": chain(64)});
    let inner = format!("{}/x", a_path(64));

    let agent = ScriptedAgent::new(vec![server_run(1, &seed, vec![vec![copy("/a", &inner)]])]);
    let watcher = StateWatcher::default();
    expect_patch_error(client_run(&agent, &watcher).await, &too_deep(0));
    watcher.expect_state(&seed);

    let agent = ScriptedAgent::new(vec![server_run(
        1,
        &seed,
        vec![vec![copy("/a/a", &inner)]],
    )]);
    let state = tokio::spawn(async move {
        let result = client_run(&agent, &StateWatcher::default())
            .await
            .expect("a state nested exactly 128 levels deep is accepted");
        // Serialize, clone and compare it, as an application would.
        let text = serde_json::to_string(&result.new_state).expect("it serializes");
        assert_eq!(text.matches('{').count(), 1 + 64 + 63);
        let copy = result.new_state.clone();
        assert_eq!(copy, result.new_state);
        result.new_state.pointer(&inner).cloned()
    })
    .await
    .expect("the run does not panic");
    assert_eq!(state, Some(chain(63)));
}
