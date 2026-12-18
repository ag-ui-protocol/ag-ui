# @ag-ui/langchain

Implementation of the AG-UI protocol for LangChain.

## Installation

```bash
npm install @ag-ui/langchain
pnpm add @ag-ui/langchain
yarn add @ag-ui/langchain
```

Peer dependencies: `@langchain/core` `>=0.3.0 <2.0.0` and `zod` `^3.25.67 || ^4.0.0`.

## Usage

```ts
import { LangChainAgent } from "@ag-ui/langchain";

// Create an AG-UI compatible agent
const agent = new LangChainAgent({
    chainFn: async ({ messages, tools, threadId }) => {
        // Your chosen llm model
        const { ChatOpenAI } = await import("@langchain/openai");
        const chatOpenAI = new ChatOpenAI({ model: "gpt-4o" });
        const model = chatOpenAI.bindTools(tools, {
            strict: true,
        });
        return model.stream(messages, { tools, metadata: { conversation_id: threadId } });
    },
})
```
