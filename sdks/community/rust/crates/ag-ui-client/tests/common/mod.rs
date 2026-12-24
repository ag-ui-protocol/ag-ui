//! A scripted agent that replays server runs through the client's real event
//! handler, shared by the tests of STATE_DELTA limits.

// Each test binary uses its own subset of these helpers.
#![allow(dead_code)]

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

pub const THREAD_ID: &str = "8c7e1f2a-0000-4000-8000-000000000000";

/// An agent whose runs replay scripted events: one script per run, in order.
pub struct ScriptedAgent {
    scripts: Mutex<VecDeque<Vec<Event>>>,
}

impl ScriptedAgent {
    pub fn new(scripts: Vec<Vec<Event>>) -> Self {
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
pub struct StateWatcher {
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
    pub fn expect_state(&self, expected: &JsonValue) {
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
pub fn json_values(value: &JsonValue) -> usize {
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

pub fn event(json: JsonValue) -> Event {
    serde_json::from_value(json).expect("a valid event")
}

/// The events of one server run: RUN_STARTED, a STATE_SNAPSHOT of `snapshot`,
/// a STATE_DELTA for each of `deltas`, and RUN_FINISHED.
pub fn server_run(run: u8, snapshot: &JsonValue, deltas: Vec<Vec<JsonValue>>) -> Vec<Event> {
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

pub fn copy(from: &str, path: &str) -> JsonValue {
    json!({"op": "copy", "from": from, "path": path})
}

/// One client run of `agent`.
pub async fn client_run(
    agent: &ScriptedAgent,
    watcher: &StateWatcher,
) -> Result<RunAgentResult<JsonValue>, AgentError> {
    agent
        .run_agent(&RunAgentParams::new(), (watcher.clone(),))
        .await
}

/// Checks that a run failed because a delta was rejected with `reason`.
pub fn expect_patch_error(result: Result<RunAgentResult<JsonValue>, AgentError>, reason: &str) {
    match result {
        Err(AgentError::Execution { message }) => {
            assert_eq!(message, format!("Failed to apply state patch: {reason}"))
        }
        Err(error) => panic!("the run failed with another error: {error}"),
        Ok(result) => panic!(
            "the run succeeded: no delta was rejected, and the state has {} JSON values",
            json_values(&result.new_state)
        ),
    }
}
