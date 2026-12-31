# ADK Go examples

One server with one agent per AG-UI feature:

| Route | Shows |
| --- | --- |
| `/agentic_chat` | Streaming chat and frontend tools |
| `/backend_tool_rendering` | A tool that runs on the server |
| `/human_in_the_loop` | A frontend tool that waits for the user |
| `/interrupt` | A server tool that pauses for the user's answer |
| `/shared_state` | State that the agent and the user both edit |
| `/tool_based_generative_ui` | UI rendered from tool arguments |

## Run

```bash
export GOOGLE_API_KEY=...
go run .
```

| Variable | Default | |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address to listen on |
| `PORT` | `8000` | |
| `ADK_GO_MODEL` | `gemini-2.5-flash` | |

Try it:

```bash
curl -N localhost:8000/agentic_chat -d '{
  "threadId": "thread-1", "runId": "run-1", "state": {}, "tools": [], "context": [], "forwardedProps": {},
  "messages": [{ "id": "1", "role": "user", "content": "Hi" }]
}'
```

The server has no authentication: everybody is the same demo user. Do not expose it.
