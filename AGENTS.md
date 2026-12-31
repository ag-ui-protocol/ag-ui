<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

# General Guidelines for working with Nx

- For requests to add A2UI rendering to AG-UI applications or to scaffold an
  AG-UI + A2UI quickstart, use
  `skills/ag-ui-a2ui-integration/SKILL.md`.
- When running tasks (for example build, lint, test, e2e, etc.), always prefer running the task through `nx` (i.e. `nx run`, `nx run-many`, `nx affected`) instead of using the underlying tooling directly
- You have access to the Nx MCP server and its tools, use them to help the user
- When answering questions about the repository, use the `nx_workspace` tool first to gain an understanding of the workspace architecture where applicable.
- When working in individual projects, use the `nx_project_details` mcp tool to analyze and understand the specific project structure and dependencies
- For questions around nx configuration, best practices or if you're unsure, use the `nx_docs` tool to get relevant, up-to-date docs. Always use this instead of assuming things about nx configuration
- If the user needs help with an Nx configuration or project graph error, use the `nx_workspace` tool to get any errors
- For Nx plugin best practices, check `node_modules/@nx/<plugin>/PLUGIN.md`. Not all plugins have this file - proceed without it if unavailable.

<!-- nx configuration end-->

# Pull requests

## Local browser tests

Use `node scripts/local-browser/run.mjs protocol-fixture` from the repository
root for the self-contained Chromium protocol fixture. Browser tests on Mac must
run only in isolated Docker containers, including indirect unit-test launches;
never launch a host browser, even headless, or use a host-browser fallback.
This applies to MCP, raw CLI and IDE launches, nested tests, UI and report
viewers, and browser-capable dry runs. Refuse unsupported paths before reading
credentials or starting tools or services.
Missing Docker and unsupported suites fail explicitly. Full Dojo matrix lanes
and native-platform tests are not covered by this fixture command; see
[suite coverage and limitations](scripts/local-browser/README.md).

## Drafts and CI

Run applicable tests locally as you work. Keep your PR in draft while iterating
to defer ordinary CI checks.
Open with `gh pr create --draft` (or `draft=true` in the creation API) and batch
changes before pushing.
Drafts defer ordinary TypeScript/Python checks, .NET and community SDK tests,
integration tests, Dojo, and fork npm preview builds. Security scans, policy
checks, and lightweight merge guards still run. Python preview builds and non-PR push builds still run.
The `required-checks` gate deliberately fails while deferred; a skipped job is
not evidence of validation. This is guidance, not a requirement to open every
PR as a draft, and CI never changes a PR's state.

Mark ready once authorized for review. Only checks applicable to the changed
paths run, including when marked ready without a new commit and on subsequent
pushes. Reopening or editing a ready PR also revalidates it (including base
retargeting). Returning to draft defers new ordinary PR work. The merge gate
requires current head/base/merge-tree metadata and results from its own ready
run; a stale or missing result fails closed. Independent SDK/Dojo workflows
retain their existing path filters and do not become required checks. Ordinary ready pushes
supersede older ready work. Draft events use a separate cancellation group so
a delayed draft event cannot cancel current ready work. Already-running ready
work can continue after conversion to draft until a new ready run supersedes it.

## Before and after screenshots

Every PR that changes something people can see must show it in the PR
description, as before and after images. That covers docs pages and the docs
site's styles, banners and navigation, the Dojo and other apps under `apps/`,
example apps, and any rendered UI an integration produces. When the change is
about motion or interaction (animation, hover, a multi-step flow), add a short
recording (GIF or MP4) as well.

- **Same framing for both.** Same page, viewport width, theme and scroll
  position, so the two images differ only by the change. Add a dark-mode row
  and a narrow (mobile) row when the change affects them.
- **Where each side comes from.** "Before" is the current production site or
  `main`. "After" is the PR's preview deploy or a local build of the branch.
  When neither can render the change, use the closest faithful render (for
  example the PR's CSS and markup injected into the live page) and label it as
  that in the PR.
- **Layout.** A two-column table, one row per view:

  ```md
  | Before         | After         |
  | -------------- | ------------- |
  | ![before](url) | ![after](url) |
  ```

- **Hosting the images.** In the GitHub web UI, paste or drag them into the
  description. When you can't (for example from an agent or the API), commit
  them to the `pr-assets` branch under a folder named after the PR number, and
  link them by commit SHA:
  `https://raw.githubusercontent.com/ag-ui-protocol/ag-ui/<sha>/<pr-number>/<file>`.
  `pr-assets` is an orphan branch that is never merged. Don't commit
  screenshots to the PR's own branch.
- **No visual change.** SDK internals, tests and CI changes need no images.
  Write "No visual changes" in the description instead.

## PMM review

Every PR description has a `## PMM review` section. The `pmm-review` check
(`.github/workflows/pr-description.yml`) fails without it. Review the change
with a product marketing hat on, for anyone who will see or feel it: protocol
users reading the docs, contributors, and customers.

AG-UI is an open protocol that a lot of people have worked hard on, and its
users are serious builders. Anything we show them, above all promotion of our
own products, has to respect that. Check the change against these:

- **Respect the audience.** A mention of a product (OpenBot, CopilotKit or
  anything else) earns its place by being useful to someone building on
  AG-UI. Nothing that reads as an ad, spam or a growth hack.
- **Loudness in proportion.** The wider the reach (banner, navbar, every
  page), the quieter the treatment. No oversized or gradient banners, pop-ups
  or flashing elements. Prominence follows how relevant the thing is to the
  reader at that point.
- **Explain before you redirect.** Don't send readers straight off-site from
  site-wide placements. Link to a docs page that explains what it is and why
  it matters to them, and let that page link out.
- **Place it where the intent is.** Put it in the reader's path at the moment
  it helps (for example after Quickstart, once they have an agent), not
  wedged between core concepts.
- **Brand.** Each product's name and logo use that product's own design
  language. The surface around it follows the docs and CopilotKit's current
  visual language (minimal; pixel textures used lightly), and nothing
  off-brand.
- **Quality bar.** Minimal and well crafted, at the level of the best
  developer sites (think Vercel). Check light mode, dark mode and mobile.
- **Copy.** Plain, direct and specific. No hype. Every claim must be true and
  checkable against the product or its docs.
- **Measurable.** Outbound links to our products carry UTM tags, with
  `utm_content` set per placement so each placement can be measured.

Write the section as a few short lines: who sees the change, how loud it is
and why that level is right, brand and copy notes, and how clicks are
tracked. For a change nobody outside the team will notice, write
`No user-facing impact: <why>`.
