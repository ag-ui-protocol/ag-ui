<!--

**Please PLEASE reach out to us first before starting any significant work on new or existing features.**

By the time you've gotten here, you're looking at creating a pull request so hopefully we're not too late.

We love community contributions! That said, we want to make sure we're all on the same page before you start.
Investing a lot of time and effort just to find out it doesn't align with the upstream project feels awful, and we don't want that to happen.
It also helps to make sure the work you're planning isn't already in progress.

As described in our contributing guide, please file an issue first: https://github.com/ag-ui-protocol/ag-ui/issues
Or, reach out to us on Discord: https://discord.gg/Jd3FzfdJa8

Take a look at the contributing guide:
https://github.com/ag-ui-protocol/ag-ui/blob/main/CONTRIBUTING.md

-->

Run applicable tests locally as you work. Keep your PR in draft to avoid running
the same CI checks on every iteration while preparing it for review.
Run local browser tests only in isolated Docker containers; see
[`scripts/local-browser/README.md`](../scripts/local-browser/README.md) for the
fixture command and unsupported suites. The same boundary applies to browser
MCP, raw CLI, IDE and nested launches, UI/report viewers, and browser-capable
dry runs. Never fall back to a host browser.

Open with `gh pr create --draft` (or `draft=true`) and batch changes before
pushing. Security and policy checks still run; Python previews and non-PR push
builds remain enabled. Once authorized for review, mark ready. Applicable checks
run without another push and on subsequent pushes. Deferred drafts intentionally
do not pass `required-checks`. See "Drafts and CI" in `AGENTS.md`.

## PMM review

<!-- Required (the pmm-review check fails without it). Review with a product marketing hat on:
     does this respect the AG-UI audience, is its loudness in proportion, does it explain before
     it redirects, does it follow each product's brand, is the copy plain and true, are outbound
     links tracked? See "PMM review" in AGENTS.md.
     For internal changes write: No user-facing impact: <why> -->

- **Audience:**
- **Loudness and placement:**
- **Brand and copy:**
- **Links and tracking:**

## Screenshots

<!-- Required when this PR changes anything visible (docs, site, Dojo, apps, examples).
     Same page, viewport and theme for both columns. Add rows for dark mode or mobile if affected.
     See "Pull requests" in AGENTS.md. Otherwise write: No visual changes. -->

| Before | After |
| ------ | ----- |
|        |       |
