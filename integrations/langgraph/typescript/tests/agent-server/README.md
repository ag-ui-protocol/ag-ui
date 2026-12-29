# Agent Server streaming tests

The TypeScript adapter runs against two local Python graphs. They use a
deterministic chat model and need no API keys. The tests create threads, so
point them at the fixture server only.

From this directory, start Agent Server with v3 endpoints disabled.

```sh
FF_V2_EVENT_STREAMING=false uv run --no-project --python 3.12 \
  --with 'langgraph-cli[inmem]==0.5.1' --with langgraph-api==0.20.2 \
  --with langgraph==1.3.3 langgraph dev --no-browser --no-reload --port 2024
```

From the repository root in another terminal, run the live tests.

```sh
LANGGRAPH_TEST_SERVER_URL=http://127.0.0.1:2024 \
  pnpm nx run @ag-ui/langgraph:test -- src/__tests__/agent-server.test.ts
```

Without `LANGGRAPH_TEST_SERVER_URL`, the package suite skips the live tests.
The clean disconnect test in `sse-drop-recovery.test.ts` runs in both cases.
