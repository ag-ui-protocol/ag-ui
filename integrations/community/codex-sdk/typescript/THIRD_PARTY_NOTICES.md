# Bundled dependencies

This package bundles OpenAI Codex TypeScript SDK 0.167.1 from https://github.com/openai/codex/tree/rust-v0.167.1/sdk/typescript under the Apache License 2.0. Its license is included in `licenses/openai-codex-sdk-LICENSE`.

The bundled SDK differs from the published SDK only by a stdin error listener in its executable writer. The listener records the stream error and stops its owned launcher, preventing an unhandled EPIPE from terminating the host. The build verifies the exact pinned version and patch location. The public SDK types and separately pinned Codex CLI are unchanged.
