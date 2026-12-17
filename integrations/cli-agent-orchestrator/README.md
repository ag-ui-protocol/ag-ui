# CLI Agent Orchestrator (CAO) in the AG-UI Dojo — run it locally

[CLI Agent Orchestrator](https://github.com/awslabs/cli-agent-orchestrator) runs coding-agent
CLIs (Claude Code, Kiro CLI, Codex, and others) as real processes in tmux and serves AG-UI at
`POST /agui/v1/run`. When one of those CLIs stops at a permission prompt, CAO reports it as an
AG-UI interrupt, and the answer you give in the browser is typed into that CLI.

This integration is **local only**. Nothing is hosted, and CI never runs real CAO or a coding CLI,
because those need a CLI that is logged in on your machine. CI runs the Dojo page against a stub
of CAO's run endpoint instead (see [Check it yourself](#check-it-yourself)). In the Dojo it backs
one page, **Tool Approval**.
The other standard Dojo features are left out because CAO can't genuinely back them yet.

## How the demo works

1. A Claude Code agent, run by CAO in tmux, is told to write one file. Claude Code stops and
   asks permission.
2. You send any message in the Dojo chat. The Dojo calls `POST /agui/v1/run`, CAO answers
   `RUN_FINISHED` with an `interrupt` outcome, and the page shows an approval card.
3. **Approve** makes CAO press Enter in that terminal, so the file is written. **Reject** makes
   it press Escape, so the write is declined. If sending the answer fails, the card stays with a
   "Delivery unconfirmed" notice, and answering again resumes the same interrupt.

> The Dojo message does **not** instruct the agent. CAO's run endpoint does not route chat text
> to agents; the agent's task is started from the command line (step 4 below). The message only
> collects the approval that is waiting.

The card shows the prompt type, the CLI and the terminal id, but not the prompt's text. CAO
puts only metadata on the AG-UI wire, never terminal output, so the tmux pane is where you see
what is being asked.

**Limit: two browsers, one prompt.** If you open the demo in two browsers, the first answer wins.
CAO keeps it and ignores a later, different answer sent from the other browser's old card. CAO
answers that request as a success, so nothing in its reply tells the second browser that its
answer was ignored.

## Prerequisites

- macOS or Linux, with `tmux`, `curl` and [`uv`](https://docs.astral.sh/uv/)
- Python 3.11 or later for CAO (`uv` downloads one if none is installed)
- Node.js 22 and `pnpm` (see the [Dojo README](../../apps/dojo/README.md))
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code), installed, logged in, and past its
  first-run setup: run `claude` once in a normal terminal and finish every setup screen it shows
  before you start the demo. Being logged in is not enough; on a clean machine the demo agent
  otherwise stops at that setup and never reaches the permission prompt. The demo uses the
  `haiku` model and costs a few hundred tokens.
- **Claude Code 2.1.334.** Current Claude Code (2.1.351) rewords its permission prompt, and CAO
  2.5.5 and 2.6.0 do not recognise the new wording: the agent waits at its prompt and no card
  appears. Use 2.1.334 until a CAO release after 2.6.0 says it supports the new wording, for
  example with `npm install -g @anthropic-ai/claude-code@2.1.334`, and check `claude --version`
  before you start.

## Run it

1. **Install CAO.** The demo needs CAO fixes (the run finishing after a decision, detecting Claude
   Code's permission prompt, and starting current Claude Code versions) that were first released in
   CAO 2.5.5. This is the version this integration was checked with, together with Claude Code
   2.1.334:

   ```bash
   uv tool install 'cli-agent-orchestrator[agui]==2.5.5'
   ```

   CAO 2.6.0 is the newest release on PyPI. It contains the commit below, but this integration
   hasn't been checked with CAO 2.6.0 and Claude Code 2.1.334 together.

   To try a later CAO, install the commit this integration was last checked against. It is part of
   CAO 2.6.0:

   ```bash
   uv tool install 'cli-agent-orchestrator[agui] @ git+https://github.com/awslabs/cli-agent-orchestrator@13a73beb7b3f5372f98ede3bacc5da4730b44aba'
   ```

   That commit reports version 2.5.5 in its metadata, the same as the release above, and the two
   work the same way here. With Claude Code 2.1.334, the card names the prompt
   `claude-code:unknown_prompt` on 2.5.5 and `claude-code:permission_request` on that commit,
   which classifies Claude Code's prompt from its raw output
   ([cli-agent-orchestrator#1515](https://github.com/awslabs/cli-agent-orchestrator/pull/1515)).
   Approve and Reject behave the same on both.

2. **Start CAO and the agent.** All the commands below use paths relative to **the checkout root**
   (the top-level directory of your ag-ui clone, not a subdirectory such as `apps/dojo`). Start
   from there:

   ```bash
   cd /path/to/your/ag-ui/checkout
   integrations/cli-agent-orchestrator/scripts/run-local.sh
   ```

   Each run gets its own temp directory and its own `cao-server` on `127.0.0.1:9898`
   (`CAO_PORT` changes it, and `PORT` does when `CAO_PORT` is unset; the script refuses a port that is taken), with `CAO_AGUI_ENABLED=1` and
   CAO state (database, profiles) kept inside that directory. Only the agent this run launches can
   raise an approval. On a shared tmux server, the Dojo's fleet snapshot can still list the names
   and ids of other `cao-` sessions, but never their prompts or output. The script installs the [`agui-approver`](agui-approver.md)
   profile, launches the agent in a fresh temp directory, so its one file write never touches this
   repository, and prints `RUN_DIR`, `CAO_URL` and `SESSION`. Keep the `RUN_DIR` line: teardown
   needs it.

   **The demo can change one setting of yours.** CAO 2.5.5 and 2.6.0 set
   `skipDangerousModePermissionPrompt` to `true` in `~/.claude/settings.json` every time they
   launch Claude Code, whatever the permission mode
   ([CAO issue #1781](https://github.com/awslabs/cli-agent-orchestrator/issues/1781)). A CAO that
   writes the key only when it launches Claude Code with `--dangerously-skip-permissions` would not
   touch your file with this demo, which uses the default permission mode. `run-local.sh` records
   that one key before CAO starts (never the rest of the file). `--down` sets it back to what it was
   when the key is `true` at that moment and was not `true` before, so a `true` that you or Claude
   Code added during the run is undone too. Other settings you change while the demo runs stay. CAO
   rewrites the file when it sets the key, so its indentation may differ afterwards. If the file
   isn't valid JSON, the script won't start, because those CAO versions would replace it. If
   `--down` can't restore the key, or can't hand it to another demo that is still running, it says
   so, keeps the run directory so you can run `--down` on it again, and, when the file is the
   problem, prints the line to fix by hand. With two demos running, the last one to stop restores
   it.

3. **Watch the agent** (optional, in another terminal):

   ```bash
   tmux attach -t <SESSION>     # the SESSION line the script printed; detach with Ctrl-b d
   ```

   Claude Code then shows `Do you want to create approved-by-dojo.txt?`. That takes about 20
   seconds, longer if your own Claude Code hooks are slow to start.

4. **Start the Dojo** in dev mode. Local-only integrations appear in the picker only in
   development, and outside development the Dojo serves this one only when `CAO_URL` is set:

   ```bash
   cd /path/to/your/ag-ui/checkout
   pnpm install
   pnpm build --projects=demo-viewer      # first run only
   cd apps/dojo && CAO_URL=http://127.0.0.1:9898 pnpm dev -H 127.0.0.1
   ```

   `-H 127.0.0.1` keeps the Dojo on loopback. Its runtime route has no authentication and forwards
   to cao-server, so anyone who can reach the Dojo can answer the agent's permission prompts.
   The first page load compiles the route and can take about a minute.

5. **Approve.** Open <http://127.0.0.1:3000/cli-agent-orchestrator/feature/tool_approval>, send
   any message, and click **Approve** on the card. In the tmux pane Claude Code continues, writes
   `approved-by-dojo.txt`, and replies that it did.

6. **Reject.** Relaunch the demo, so a fresh agent in a fresh temp directory asks again. (The
   same agent would only report that the file already exists.) The Dojo from step 4 keeps running
   in `apps/dojo` in its terminal, so **open a new terminal** and go to the checkout root:

   ```bash
   cd /path/to/your/ag-ui/checkout
   integrations/cli-agent-orchestrator/scripts/run-local.sh --down <RUN_DIR from step 2>
   integrations/cli-agent-orchestrator/scripts/run-local.sh
   ```

   When the pane shows the prompt, send another message in the Dojo and click **Reject**. Claude
   Code reports `User rejected write to approved-by-dojo.txt` and the file is not created.

7. **Tear down.** From the checkout root, in a terminal other than the Dojo's (stop the Dojo with
   Ctrl-C in its own):

   ```bash
   cd /path/to/your/ag-ui/checkout
   integrations/cli-agent-orchestrator/scripts/run-local.sh --down <RUN_DIR from the latest run>
   ```

   This stops that run's agent session and its `cao-server`, and removes its temp directories. It
   touches nothing else. If the server does not exit in time the script keeps the run directory
   and exits non-zero; run it again. The demo's CAO state lives inside the run directory, so
   nothing is left in your own CAO profile store.

## Check it yourself

Two end-to-end checks cover this integration. The CI spec,
`apps/dojo/e2e/tests/cliAgentOrchestratorTests/toolApprovalPage.spec.ts`, runs against
`scripts/ci-stub-server.mjs`, a stub that plays CAO's interrupt and resume shapes. It tests the Dojo
page against CAO's contract and needs no CAO, tmux or coding CLI. `scripts/e2e-local.sh`, below,
tests a real Claude Code CLI behind a real cao-server.

The page's unit tests run with `pnpm exec nx run demo-viewer:test:tool-approval` from the checkout
root. It builds `@ag-ui/client` and the packages it imports first; a bare
`pnpm test:tool-approval` in `apps/dojo` needs that build to have run already.

`scripts/e2e-local.sh` runs steps 2 to 7 unattended in a headless browser: approve, reject, a
message with nothing pending, and two approvals whose first answer is dropped, once before it
reaches CAO and once after CAO has acted on it (the card must stay with a "Delivery unconfirmed" notice and
the sent answer locked, and answering again must resend that same answer and finish with the file
written). It checks the card, the file, and that every run ends within 15
seconds, then tears everything down. It exits 0 only if all checks pass. It is local only and no CI
lane runs it. Set `E2E_VIDEO_DIR` or `E2E_SHOT_DIR` to keep a video or screenshots of each step.
It drives the browser with the Dojo's Playwright, so install it and its Chromium once first, from the checkout root (the Dojo terminal from step 4 is
in `apps/dojo`, which is inside the checkout but is not its root):

```bash
cd /path/to/your/ag-ui/checkout
pnpm install
pnpm build --projects=demo-viewer
(cd apps/dojo/e2e && pnpm install --ignore-scripts && npx playwright install chromium)
```

The first two commands are the same install and build as step 4. The script starts the Dojo but does
not install or build it, so both must finish before you run the check, or it fails before it reaches
the approval scenarios. The `apps/dojo/e2e` install only sets up the browser driver.

Then run it from the checkout root, with nothing else on ports 3000 or 9898 (it starts its own Dojo
and demo):

```bash
cd /path/to/your/ag-ui/checkout
integrations/cli-agent-orchestrator/scripts/e2e-local.sh
```

## Troubleshooting

- **No card appears.** The agent may not be at its prompt yet. Check the pane, then send the
  message again. A message sent while nothing is pending just finishes with no card.
- **The agent waits at a prompt, but no card appears.** CAO detects permission prompts by their
  on-screen layout. If a Claude Code update changes that layout, CAO raises no interrupt and the
  agent waits at its prompt in tmux. Check with `tmux attach -t <SESSION>`. Current Claude Code
  (2.1.351) does exactly this with CAO 2.5.5 and 2.6.0, because it rewords its permission prompt;
  use Claude Code 2.1.334 (see [Prerequisites](#prerequisites)).
- **`port 9898 is already in use`.** Something else listens there, or an earlier run is still up.
  Tear that run down with its `RUN_DIR`, or set `CAO_PORT` to a free port (and use the same port in
  the Dojo's `CAO_URL`).
- **The agent never asks permission.** The profile sets `permissionMode: default`. Without it,
  CAO launches Claude Code with `--dangerously-skip-permissions` and nothing prompts. The
  script's `cao launch --auto-approve` is unrelated: it only skips CAO's own launch confirmation.
  The other cause is your own Claude Code settings: an allow rule for `Write` (for example in
  `~/.claude/settings.json` under `permissions.allow`) means Claude Code never asks.
- **The pane shows a Claude Code login or first-run setup screen** instead of
  `Do you want to create approved-by-dojo.txt?`. That is not the permission prompt, and CAO raises
  no interrupt for it. Tear the run down, run `claude` once in a normal terminal, finish login and
  setup, then rerun the script.
- **Security.** `cao-server` has authentication turned off by default and runs commands for
  anyone who can reach it. The script only ever binds `127.0.0.1`.

## Using the client elsewhere

The TypeScript client, [`@ag-ui/cli-agent-orchestrator`](typescript/README.md), is a plain
`HttpAgent` and uses whatever URL you pass it; it does not pick a port. Use
`http://127.0.0.1:9898/agui/v1/run` for a server started by `scripts/run-local.sh` (or your
`CAO_PORT`), and `http://127.0.0.1:9889/agui/v1/run` for a `cao-server` started on CAO's own
default port. CAO's AG-UI surface is documented in
the CAO repository's [`docs/agui.md`](https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/agui.md).
