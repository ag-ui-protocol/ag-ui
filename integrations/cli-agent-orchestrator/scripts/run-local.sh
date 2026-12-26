#!/usr/bin/env bash
# Bring up (or tear down) the local CAO side of the AG-UI Dojo tool approval demo:
# its own loopback cao-server with AG-UI enabled, plus one Claude Code agent that
# is about to ask permission to write a file.
#
#   scripts/run-local.sh              start a run; prints its RUN_DIR, CAO_URL and SESSION
#   scripts/run-local.sh --down DIR   stop exactly the server and session that run DIR recorded
#
# Every run owns a fresh temp directory (RUN_DIR) and its own cao-server with its
# own CAO state (CAO_HOME_DIR inside RUN_DIR), so the demo never shares sessions,
# prompts or files with any other CAO. There is no shared lock or state: a second
# run needs another port, and refuses if the port is taken.
#
# Environment:
#   CAO_PORT   default 9898. Loopback only: cao-server has no authentication.
#   PORT       used when CAO_PORT is not set, as the Dojo scripts do.
#
# The demo can change one setting of yours. CAO 2.5.5 and 2.6.0 write
# "skipDangerousModePermissionPrompt": true into ~/.claude/settings.json every time they launch
# Claude Code, whatever the permission mode (this demo uses the default one). CAO 2.7.0 does not
# write it for this demo. Before CAO starts,
# this script records what that one key was (claude-skip-prompt.mjs; it keeps the key and nothing
# else of the file). --down restores it when the key is true at that moment and was not true
# before, so a true that you or Claude Code added during the run is undone too. It leaves the rest
# of the file as it is at that moment. If it can't, it says so and prints the one line to fix.
# CAO issue 1781 (https://github.com/awslabs/cli-agent-orchestrator/issues/1781) is about this write;
# a CAO that writes the key only with --dangerously-skip-permissions would not touch the file here.
#
# The agent's Claude Code runs with DISABLE_AUTOUPDATER=1 (passed with cao launch --env), so its
# version stays fixed while the demo runs.
#
# Written for bash 3.2, which is what macOS ships.
set -euo pipefail

# CAO has no authentication, so its trust model is localhost only: the server
# below always binds 127.0.0.1, and only the port is configurable.
PORT="${CAO_PORT:-${PORT:-9898}}"
PROFILE="agui-approver"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROFILE_FILE="$SCRIPT_DIR/../agui-approver.md"
SETTING_HELPER="$SCRIPT_DIR/claude-skip-prompt.mjs"
CLAUDE_SETTINGS="${HOME:-}/.claude/settings.json"   # where CAO 2.5.5 and 2.6.0 write the key (2.7.0 does not)
TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"
START_TIMEOUT="${CAO_START_TIMEOUT:-60}"   # seconds to wait for cao-server /health
STOP_TIMEOUT="${CAO_STOP_TIMEOUT:-30}"     # seconds to wait for cao-server to exit
SHUTDOWN_TIMEOUT="${CAO_SHUTDOWN_TIMEOUT:-10}"   # seconds to give `cao shutdown`
BASE="http://127.0.0.1:$PORT"

die() { echo "run-local: $*" >&2; exit 1; }
server_up() { curl -fsS -m 2 "$BASE/health" >/dev/null 2>&1; }

# The start time of a process, as `ps` prints it. A pid alone can be reused by
# another process, so the run records pid and start time together.
proc_start() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }

# Whether pid is the cao-server run dir $2 started: same command, same start time.
is_our_server() {
  ps -o command= -p "$1" 2>/dev/null | grep -q 'cao-server' || return 1
  recorded="$(cat "$2/server.start" 2>/dev/null || true)"
  [ -n "$recorded" ] && [ "$(proc_start "$1")" = "$recorded" ]
}

# Whether pid is still running. `kill -0` also succeeds for a zombie (a
# process that has exited but whose parent has not reaped it, as under a
# container PID 1 that does not reap), so a zombie counts as stopped. If `ps`
# prints nothing for a live pid, the pid counts as running.
running() {
  kill -0 "$1" 2>/dev/null || return 1
  state="$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' ')"
  [ "${state#Z}" = "$state" ]
}

# Put back the one Claude Code setting this run's CAO changed (see the top of this file). Returns 1 if
# it could not, after saying why and how to fix it by hand; the caller then keeps the run dir, so
# this can be retried with --down once the file is readable.
#
# If another demo on the same settings file is still running, this one leaves the key to it: the
# other demo puts it back when it stops, and gets this run's "before" if it recorded the key after
# this run changed it. A run counts as running while its server is ours and it is not itself
# stopping. A demo on another settings file (another HOME, same TMPDIR) does not count, so this run
# restores its own file as if it were alone.
restore_setting() {
  rec="$1/claude-setting.before"
  [ -f "$rec" ] || return 0
  others=0
  for other in "$(dirname "$1")"/cao-agui-run.*; do
    [ "$other" != "$1" ] && [ -f "$other/.cao-agui-run" ] && [ ! -L "$other" ] && [ -O "$other" ] || continue
    [ -f "$other/claude-setting.before" ] && [ ! -e "$other/stopping" ] || continue
    opid="$(cat "$other/server.pid" 2>/dev/null || true)"
    [ -n "$opid" ] && running "$opid" && is_our_server "$opid" "$other" || continue
    # Status 4: the other demo looks after a different settings file, so it is not counted.
    # If the hand-over fails, this run's record is the only one that knows the original, so keep it.
    if msg="$(node "$SETTING_HELPER" handover "$rec" "$other/claude-setting.before" 2>&1)"; then
      others=1
    elif [ $? -eq 4 ]; then
      continue
    else
      echo "run-local: could not hand skipDangerousModePermissionPrompt over to the demo in $other: $msg" >&2
      echo "run-local: run '$0 --down $1' again; run dir $1 kept" >&2
      return 1
    fi
  done
  if [ "$others" -eq 1 ]; then
    echo "run-local: another demo is still running; it puts skipDangerousModePermissionPrompt back when it stops"
    return 0
  fi
  if msg="$(node "$SETTING_HELPER" restore "$rec" 2>&1)"; then
    [ -z "$msg" ] || echo "run-local: $msg"
    return 0
  fi
  echo "run-local: could not put skipDangerousModePermissionPrompt back: $msg" >&2
  echo "run-local: fix the file, then run '$0 --down $1' again; run dir $1 kept" >&2
  return 1
}

# Stop exactly what run dir $1 recorded: its tmux session and its server, then
# remove the run dir (which holds the workdir). If the server does not exit in time, keep the run dir (and its pid
# file) and return 1, so the stop can be retried.
stop_run() {
  dir="$1"
  [ -f "$dir/.cao-agui-run" ] && [ ! -L "$dir" ] && [ -O "$dir" ] || die "$dir is not a run directory made by this script"
  : >"$dir/stopping"
  session="$(cat "$dir/session" 2>/dev/null || true)"
  if [ -n "$session" ]; then
    # `cao shutdown` has no timeout of its own, so give it a deadline and move
    # on to the exact-session fallback and the bounded server stop either way.
    (CAO_HOME_DIR="$dir/home" CAO_API_HOST=127.0.0.1 CAO_API_PORT="$(cat "$dir/port")" exec cao shutdown --session "cao-$session") >/dev/null 2>&1 &
    sd=$!
    i=0
    while kill -0 "$sd" 2>/dev/null && [ "$i" -lt "$SHUTDOWN_TIMEOUT" ]; do i=$((i + 1)); sleep 1; done
    if kill -0 "$sd" 2>/dev/null; then kill "$sd" 2>/dev/null || true; kill -9 "$sd" 2>/dev/null || true; fi
    wait "$sd" 2>/dev/null || true
    tmux kill-session -t "=cao-$session" 2>/dev/null || true
  fi
  pid="$(cat "$dir/server.pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && running "$pid"; then
    is_our_server "$pid" "$dir" || die "pid $pid is not the cao-server this run started (different process or start time); not stopping it (run dir $dir kept)"
    kill "$pid" 2>/dev/null || true
    i=0
    while running "$pid" && [ "$i" -lt "$STOP_TIMEOUT" ]; do i=$((i + 1)); sleep 1; done
    if running "$pid"; then
      echo "run-local: cao-server (pid $pid) is still running after ${STOP_TIMEOUT}s; kept $dir, run '$0 --down $dir' again" >&2
      return 1
    fi
  fi
  restore_setting "$dir" || return 1
  # The agent's work dir lives inside the run dir, so this removes it too.
  rm -rf "$dir"
}

if [ "${1:-}" = "--down" ]; then
  [ $# -eq 2 ] || die "usage: $0 --down RUN_DIR"
  stop_run "$2" || exit 1
  echo "demo torn down"
  exit 0
fi
[ $# -eq 0 ] || die "unknown argument: $1 (use --down RUN_DIR to tear down)"

for cmd in cao cao-server tmux claude curl node; do
  command -v "$cmd" >/dev/null 2>&1 || die "'$cmd' is not on PATH (see the README prerequisites)"
done
[ -f "$PROFILE_FILE" ] || die "profile not found at $PROFILE_FILE"
[ -n "${HOME:-}" ] || die "HOME is not set"
case "$PORT" in "" | *[!0-9]*) die "CAO_PORT must be a number" ;; esac

# Refuse a taken port: curl exits 7 when nothing is listening.
rc=0; curl -s -o /dev/null -m 2 "$BASE/" || rc=$?
[ "$rc" -eq 7 ] || die "port $PORT is already in use; stop what is there or set CAO_PORT"

RUN_DIR="$(mktemp -d "$TMP_ROOT/cao-agui-run.XXXXXX")" || die "could not create a run directory"
SESSION="agui-demo-${RUN_DIR##*.}"        # cao prefixes it: tmux shows "cao-agui-demo-<id>"
touch "$RUN_DIR/.cao-agui-run"
echo "$SESSION" >"$RUN_DIR/session"
echo "$PORT" >"$RUN_DIR/port"

# The cao CLI and server read these. CAO_HOME_DIR keeps the demo's profile,
# database and logs inside RUN_DIR.
export CAO_HOME_DIR="$RUN_DIR/home" CAO_API_HOST=127.0.0.1 CAO_API_PORT="$PORT"

# On failure, stop what this run started (bounded, same as --down), keep the
# original error status, and print the server log, which goes with the run dir.
OK=0
# The server this run started, until the run directory records it (see where it is launched). Until
# then this shell is the only thing that knows the server exists, so on_exit stops it by pid. That is
# safe because it is this shell's own child: its pid cannot be reused before the shell reaps it.
SERVER_PID=""
HANDED_OVER=0
INTERRUPTED=""
on_exit() {
  status=$?
  if [ "$OK" -ne 1 ]; then
    echo "run-local: failed, undoing what this run started" >&2
    if [ -n "$SERVER_PID" ] && [ "$HANDED_OVER" -ne 1 ]; then
      kill "$SERVER_PID" 2>/dev/null || true
      i=0
      while running "$SERVER_PID" && [ "$i" -lt "$STOP_TIMEOUT" ]; do i=$((i + 1)); sleep 1; done
      if running "$SERVER_PID"; then kill -9 "$SERVER_PID" 2>/dev/null || true; fi
    fi
    if [ -s "$RUN_DIR/server.log" ]; then
      echo "run-local: last lines of the cao-server log:" >&2
      tail -n 20 "$RUN_DIR/server.log" >&2 || true
      # mktemp creates the file exclusively with a random name, so a link
      # planted in the shared temp dir cannot redirect the copy.
      kept="$(mktemp "$TMP_ROOT/cao-agui-server-log.XXXXXX" 2>/dev/null || true)"
      if [ -n "$kept" ] && cp "$RUN_DIR/server.log" "$kept" 2>/dev/null; then
        echo "run-local: full server log kept at $kept" >&2
      fi
    fi
    (stop_run "$RUN_DIR") || true
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

# Record the one setting that CAO 2.5.5 and 2.6.0 are about to write (2.7.0 does not), before anything starts.
node "$SETTING_HELPER" record "$CLAUDE_SETTINGS" "$RUN_DIR/claude-setting.before" || exit 1
echo "note: CAO 2.5.5 and 2.6.0 set skipDangerousModePermissionPrompt in $CLAUDE_SETTINGS, 2.7.0 does not; --down sets it back if it is true then and was not true before"

echo "starting cao-server at $BASE (run dir: $RUN_DIR)"
# Hand the server over to the run directory: its start time first, then its pid, so a pid file always
# comes with the start time that --down checks it against (a pid with no start time is refused as not
# ours, and the server it names would be left running). Interrupts are held until both are written;
# a failure in between is cleaned up by on_exit through SERVER_PID.
trap 'INTERRUPTED=130' INT TERM HUP
CAO_AGUI_ENABLED=1 nohup cao-server --host 127.0.0.1 --port "$PORT" >"$RUN_DIR/server.log" 2>&1 &
SERVER_PID=$!
proc_start "$SERVER_PID" >"$RUN_DIR/server.start"
echo "$SERVER_PID" >"$RUN_DIR/server.pid"
HANDED_OVER=1
trap 'exit 130' INT TERM HUP
[ -z "$INTERRUPTED" ] || exit "$INTERRUPTED"
i=0
until server_up && sleep 1 && kill -0 "$(cat "$RUN_DIR/server.pid")" 2>/dev/null; do
  kill -0 "$(cat "$RUN_DIR/server.pid")" 2>/dev/null || die "cao-server exited at startup (port $PORT taken?)"
  i=$((i + 1))
  [ "$i" -le "$START_TIMEOUT" ] || die "cao-server did not answer $BASE/health within ${START_TIMEOUT}s"
  sleep 1
done

# Probe the run endpoint: it 404s when the AG-UI surface is off and 501s
# without the [agui] extra. -m 3 caps it, because CAO releases before the
# run-plane fix keep that stream open.
code="$(curl -s -o /dev/null -m 3 -w '%{http_code}' -X POST "$BASE/agui/v1/run" \
  -H 'Content-Type: application/json' \
  -d '{"threadId":"run-local","runId":"probe","state":{},"messages":[],"tools":[],"context":[],"forwardedProps":{}}' || true)"
case "$code" in
  200) ;;
  404) die "AG-UI is disabled on $BASE" ;;
  501) die "cao-server lacks the [agui] extra. Reinstall cli-agent-orchestrator with [agui]" ;;
  *) die "POST $BASE/agui/v1/run returned '$code'" ;;
esac

cao install "$PROFILE_FILE" >/dev/null
echo "installed profile $PROFILE"

# A fresh directory inside the run dir, so the agent's one file write never
# lands in this repo and teardown removes it with the run, whatever TMPDIR is.
WORKDIR="$RUN_DIR/work"
mkdir -m 700 "$WORKDIR"
echo "$WORKDIR" >"$RUN_DIR/workdir"

# Turn off Claude Code's desktop notification in this work dir only. About 6 seconds after a prompt
# appears, some terminals (seen with iTerm2) get a notification, which tmux passes through as an
# escape sequence. CAO 2.7.0 draws that text over the "Yes" row of its copy of the screen, then
# refuses every Approve because the cursor is not on "Yes". It is in the run dir, so teardown
# removes it, and your own Claude Code settings are not touched.
mkdir -m 700 "$WORKDIR/.claude"
printf '%s\n' '{"preferredNotifChannel":"notifications_disabled"}' >"$WORKDIR/.claude/settings.local.json"

echo "launching $PROFILE in $WORKDIR (Claude Code takes ~20s to start)"
# --auto-approve only skips cao launch's confirmation prompt. It does not change
# the tool policy: permission prompts still reach the Dojo as approval cards.
# DISABLE_AUTOUPDATER=1 keeps the version of the agent's Claude Code fixed while the demo runs: a
# later version may reword the permission prompt again. It goes through --env because cao-server does not pass its own environment to the agent.
cao launch --agents "$PROFILE" --session-name "$SESSION" --working-directory "$WORKDIR" \
  --env DISABLE_AUTOUPDATER=1 --headless --auto-approve --async "Do your task now." >/dev/null

OK=1
cat <<EOT

RUN_DIR=$RUN_DIR
CAO_URL=$BASE
SESSION=cao-$SESSION

The agent is starting and will stop at a Claude Code permission prompt.

  Dojo:       cd apps/dojo && CAO_URL=$BASE pnpm dev -H 127.0.0.1
  Dojo page:  http://127.0.0.1:3000/cli-agent-orchestrator/feature/tool_approval
  Watch it:   tmux attach -t cao-$SESSION   (detach with Ctrl-b d)
  Tear down:  $0 --down $RUN_DIR
EOT
