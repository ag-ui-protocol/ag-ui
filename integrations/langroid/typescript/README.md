# @ag-ui/langroid

TypeScript client integration for Langroid agents with AG-UI.

## Installation

This package is not published to npm: it is marked `"private": true` (see
`src/index.ts`). `LangroidHttpAgent` is a subclass of `HttpAgent` that adds no
behavior, so outside this repository install `@ag-ui/client` and use
`HttpAgent` directly:

```bash
npm install @ag-ui/client
```

```typescript
import { HttpAgent } from "@ag-ui/client";

const agent = new HttpAgent({
  url: "http://localhost:8000/",
});
```

## Usage in this repository

```typescript
import { LangroidHttpAgent } from "@ag-ui/langroid";

const agent = new LangroidHttpAgent({
  url: "http://localhost:8000/",
});

// Use the agent with AG-UI clients
```

## Features

- **HTTP Agent** – Connect to Langroid Python servers via HTTP
- **Event Streaming** – Full support for AG-UI event streaming
- **Type Safety** – Fully typed with TypeScript

## Requirements

- Langroid Python server running (see `../python/README.md`)
- AG-UI compatible client

