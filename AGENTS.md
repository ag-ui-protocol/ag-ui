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
  | Before | After |
  | --- | --- |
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
