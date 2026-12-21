//! The copy operations of the JSON Patches that a server sends in STATE_DELTA
//! events may write 1,000,000 JSON values per run in all. A copy writes a
//! clone of its source, so copying the root into a new member doubles the
//! state: without the budget, a delta of about 30 such copies (1.2 KB) builds
//! billions of values. The patches below stay near the budget, so that a
//! client without it builds a few million values at most.

use ag_ui_client::agent::{AgentError, RunAgentResult};
use ag_ui_client::core::JsonValue;
use ag_ui_client::core::event::Event;
use ag_ui_client::core::types::RunAgentInput;
use ag_ui_client::subscriber::{AgentSubscriber, AgentSubscriberParams};
use ag_ui_client::{Agent, RunAgentParams};
use async_trait::async_trait;
use futures::stream::{self, BoxStream, StreamExt};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// Why a delta whose copies go past the budget fails. The budget is written
/// out, so a changed budget fails here.
const PAST_THE_BUDGET: &str =
    "the copy would take the run past its copy budget of 1000000 JSON values";

const THREAD_ID: &str = "8c7e1f2a-0000-4000-8000-000000000000";

/// An agent whose runs replay scripted events: one script per run, in order.
struct ScriptedAgent {
    scripts: Mutex<VecDeque<Vec<Event>>>,
}

impl ScriptedAgent {
    fn new(scripts: Vec<Vec<Event>>) -> Self {
        Self {
            scripts: Mutex::new(scripts.into()),
        }
    }
}

#[async_trait]
impl Agent for ScriptedAgent {
    async fn run(
        &self,
        _input: &RunAgentInput,
    ) -> Result<BoxStream<'async_trait, Result<Event, AgentError>>, AgentError> {
        let events = self
            .scripts
            .lock()
            .unwrap()
            .pop_front()
            .expect("a script for every run");
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    }
}

/// Keeps the last state that a run showed its subscribers.
#[derive(Clone, Default)]
struct StateWatcher {
    last: Arc<Mutex<JsonValue>>,
}

#[async_trait]
impl AgentSubscriber for StateWatcher {
    async fn on_state_changed(
        &self,
        params: AgentSubscriberParams<'async_trait, JsonValue, JsonValue>,
    ) -> Result<(), AgentError> {
        *self.last.lock().unwrap() = params.state.clone();
        Ok(())
    }
}

impl StateWatcher {
    /// Checks that the state is `expected`: the state from before a rejected
    /// delta, which must leave it unchanged.
    fn expect_state(&self, expected: &JsonValue) {
        let last = self.last.lock().unwrap();
        // Not assert_eq!, which would print a state that grew.
        assert!(
            *last == *expected,
            "the state changed: it has {} JSON values, not {}",
            json_values(&last),
            json_values(expected)
        );
    }
}

/// Number of JSON values in `value`, itself included, counted without recursion.
fn json_values(value: &JsonValue) -> usize {
    let mut count = 0;
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        count += 1;
        match value {
            JsonValue::Array(items) => pending.extend(items),
            JsonValue::Object(members) => pending.extend(members.values()),
            _ => {}
        }
    }
    count
}

fn event(json: JsonValue) -> Event {
    serde_json::from_value(json).expect("a valid event")
}

/// The events of one server run: RUN_STARTED, a STATE_SNAPSHOT of `snapshot`,
/// a STATE_DELTA for each of `deltas`, and RUN_FINISHED.
fn server_run(run: u8, snapshot: &JsonValue, deltas: Vec<Vec<JsonValue>>) -> Vec<Event> {
    let run_id = format!("8c7e1f2a-0000-4000-8000-0000000000{run:02}");
    let mut events = vec![
        event(json!({"type": "RUN_STARTED", "threadId": THREAD_ID, "runId": run_id})),
        event(json!({"type": "STATE_SNAPSHOT", "snapshot": snapshot})),
    ];
    for delta in deltas {
        events.push(event(json!({"type": "STATE_DELTA", "delta": delta})));
    }
    events.push(event(
        json!({"type": "RUN_FINISHED", "threadId": THREAD_ID, "runId": run_id}),
    ));
    events
}

fn copy(from: &str, path: &str) -> JsonValue {
    json!({"op": "copy", "from": from, "path": path})
}

/// One client run of `agent`.
async fn client_run(
    agent: &ScriptedAgent,
    watcher: &StateWatcher,
) -> Result<RunAgentResult<JsonValue>, AgentError> {
    agent
        .run_agent(&RunAgentParams::new(), (watcher.clone(),))
        .await
}

/// Checks that a run failed at the copy at index `operation` of a delta, which
/// writes to `path`, because it would have gone past the copy budget.
fn expect_past_the_budget(
    result: Result<RunAgentResult<JsonValue>, AgentError>,
    operation: usize,
    path: &str,
) {
    match result {
        Err(AgentError::Execution { message }) => assert_eq!(
            message,
            format!(
                "Failed to apply state patch: operation '/{operation}' failed at path '{path}': {PAST_THE_BUDGET}"
            )
        ),
        Err(error) => panic!("the run failed with another error: {error}"),
        Ok(result) => panic!(
            "the run succeeded: no delta was rejected for its copies, and the state has {} JSON values",
            json_values(&result.new_state)
        ),
    }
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

        match client_run(&agent, &watcher).await {
            Err(AgentError::Execution { message }) => {
                assert_eq!(message, format!("Failed to apply state patch: {error}"))
            }
            other => panic!("expected the patch to fail with {error:?}, got {other:?}"),
        }
        watcher.expect_state(&seed);
    }
}
