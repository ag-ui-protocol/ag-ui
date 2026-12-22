# AG-UI Rust Client

Rust client for working with the AG-UI protocol. The client API has been designed to mimic the Typescript client as 
close as possible. However, a key difference is that state & messages are not yet an attribute of an implementation of 
[`Agent`](src/agent.rs) because it would require `&mut self` for straightforward implementations. This is a work in 
progress.

## Example

For each example make sure to read the instructions on starting the associated AG-UI server.

### Basic 

```rust,no_run
// no_run: this example connects to a live AG-UI backend (127.0.0.1:3001),
// which is not available during `cargo test`. It is still compiled/type-checked.
use std::error::Error;
use ag_ui_client::{core::types::Message, Agent, HttpAgent, RunAgentParams};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>>{
	let agent = HttpAgent::builder()
		.with_url_str("http://127.0.0.1:3001/")?
		.build()?;

	let message = Message::new_user("Can you give me the current temperature in New York?");
	// Create run parameters
	let params = RunAgentParams::new().add_message(message);

	// Run the agent with the subscriber
	let result = agent.run_agent(&params, ()).await?;

    println!("{:#?}", result);
    Ok(())
}
```

`HttpAgent` does not follow redirects, so configure the final URL.

## State patch limits

`STATE_DELTA` patches from the server are applied within two limits. A patch
that goes past either one is not applied, and the run fails with an
`AgentError::Execution` whose message starts `Failed to apply state patch:`.

- **Copy budget.** The `copy` operations of all the patches in a run may write
  at most 1,000,000 JSON values and 16 MiB (16,777,216 bytes) of estimated
  serialized size together. Each copy is charged before it is made, and a
  number is charged the length of its JSON text, at least 8 bytes. The budget
  starts over only when the client starts a run (`run_agent`), never on a
  server event such as `RUN_STARTED`. The messages end with:
  - `JSON Patch copy size budget exceeded` (size);
  - `the copy would take the run past its copy budget of 1000000 JSON values` (values).
- **Depth.** No operation may nest the state more than 128 levels deep (a
  scalar is 0 levels, a container that holds only scalars is 1). The message
  ends with `JSON Patch result exceeds the maximum JSON nesting depth of 128`.

For more examples check the [examples folder](examples). 