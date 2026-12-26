# Changelog

## 0.0.5 — 2026-12-21

- The default Anthropic client follows no redirect, so the API key and the run input are not re-sent to a redirect target. A redirected request fails the run at once, and `onError` gets an error that contains `Refused a 307 redirect from <origin>`. A `client` you pass is used as it is.
- The check uses `fetchWithoutRedirects` from `@ag-ui/client`, so the `@ag-ui/client` peer dependency is now `>=1.0.7`.

### Breaking changes

- With the default client, an `ANTHROPIC_BASE_URL` that is reached through a redirect no longer works. Configure the final URL.
- On React Native or the whatwg-fetch polyfill, the default client sends nothing. Pass a `client` whose `fetch` does not follow redirects.
- `@ag-ui/client` 1.0.7 or later is required.

## 0.0.4 — 2026-10-21

- Child result delivery now persists across initial runs and reloads.
- Runtime context is forwarded across adapters.
- Canonical child results are recovered after approval.
- Text attachments are sent as UTF-8 text sources.
- Empty frontend completions are sent as `content: []` without text blocks; zero-length text parts are removed while nonempty text, errors, and supported media are retained.
- Example updated to use a system-injection-supported model.

### Breaking changes

- Empty completions now serialize as `content: []`; consumers relying on prior empty text-block output must re-verify.
- Zero-length text parts are stripped from outbound completions.

## 0.0.3 — 2026-10-15

- Preserve multipart text separators when assembling message content.
- Skip unsupported message parts without discarding associated tool calls.
- Maintain managed recovery state across stream handoff and cancellation.
- Keep tool results separate from agent state to avoid cross-contamination.
- Recover managed agent sessions and pending approvals after interruption.
- Preserve live conversation content during streaming.

### Breaking changes

None.

## 0.0.2 — 2026-10-12

- Requires AG-UI 1.0 (`@ag-ui/core` / `@ag-ui/client` `>=1.0.0`). `RUN_STARTED` declares `protocolVersion`.
- Dropped user media, including media-only user messages, and dropped audio/video tool-result parts are logged as warnings.

### Breaking changes

None.
