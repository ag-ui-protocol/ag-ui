#!/usr/bin/env bash
# Test for e2e-local.sh's Dojo startup wait, against stub node/pnpm/curl/tmux.
# No network, no browser, no CAO. Run it directly:
#
#   integrations/cli-agent-orchestrator/scripts/e2e-local.test.sh
#
# The stub `pnpm` exits at once, as a Dojo that cannot start would. The script
# must stop on that, print the Dojo log, and say the Dojo exited, rather than
# poll a closed port for the whole timeout.
#
# Written for bash 3.2, which is what macOS ships.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/e2e-local-test.XXXXXX")" || { echo "cannot create a fixture directory" >&2; exit 1; }
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "no fixture directory" >&2; exit 1; }
trap 'rm -rf "$ROOT"' EXIT
STUBS="$ROOT/bin"
mkdir -p "$STUBS" "$ROOT/tmp" || exit 1

# node: the Playwright presence checks pass.
printf '#!/bin/sh\nexit 0\n' >"$STUBS/node"
printf '#!/bin/sh\nexit 0\n' >"$STUBS/tmux"
# curl: by default nothing is listening, so no port answers. With STUB_CURL_MODE=404 the status poll
# (the call that asks for -w) answers 404 and writes response headers to the -D file.
cat >"$STUBS/curl" <<'STUB'
#!/bin/sh
hdr=""; wflag=0
while [ $# -gt 0 ]; do
  case "$1" in -D) hdr="$2"; shift ;; -w) wflag=1 ;; esac
  shift
done
# up: nothing listens before the Dojo starts (a call without -w, the script's own check), then the page answers 200.
if [ "${STUB_CURL_MODE:-down}" = up ]; then
  [ "$wflag" = 1 ] && { printf 200; exit 0; }
  exit 7
fi
if [ "${STUB_CURL_MODE:-down}" = 404 ] && [ "$wflag" = 1 ]; then
  [ -n "$hdr" ] && printf 'HTTP/1.1 404 Not Found\r\nx-stub-header: yes\r\nContent-Type: text/html\r\n\r\n' >"$hdr"
  printf 404
  exit 0
fi
echo 000
exit 7
STUB
# pnpm: the Dojo dies at once and says why.
printf '#!/bin/sh\necho "dojo-stub: cannot start" >&2\nexit 1\n' >"$STUBS/pnpm"
chmod +x "$STUBS"/*

FAILS=0
check() {
  if [ "$2" = ok ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS + 1)); fi
}

out="$(PATH="$STUBS:$PATH" TMPDIR="$ROOT/tmp" DOJO_PORT=39999 bash "$SCRIPT_DIR/e2e-local.sh" 2>&1)"
status=$?

if [ "$status" -ne 0 ]; then check "a Dojo that exits at startup fails the script" ok; else check "a Dojo that exits at startup fails the script" no; fi
case "$out" in *"the Dojo exited during startup"*) check "the message says the Dojo exited" ok ;; *) check "the message says the Dojo exited" no ;; esac
case "$out" in *"dojo-stub: cannot start"*) check "the Dojo log tail is printed" ok ;; *) check "the Dojo log tail is printed" no ;; esac
case "$out" in *"did not serve the Tool Approval page"*) check "it did not fall through to the timeout message" no ;; *) check "it did not fall through to the timeout message" ok ;; esac

# A Dojo that stays up but keeps answering 404: the script must give up at the deadline and say what it saw.
printf '#!/bin/sh\necho "dojo-stub: up but serving nothing" >&2\nexec sleep 60\n' >"$STUBS/pnpm"
chmod +x "$STUBS/pnpm"
out2="$(PATH="$STUBS:$PATH" TMPDIR="$ROOT/tmp" DOJO_PORT=39998 STUB_CURL_MODE=404 E2E_DOJO_WAIT=2 bash "$SCRIPT_DIR/e2e-local.sh" 2>&1)"
status2=$?
if [ "$status2" -ne 0 ]; then check "a Dojo that keeps answering 404 fails the script" ok; else check "a Dojo that keeps answering 404 fails the script" no; fi
case "$out2" in *"did not serve the Tool Approval page within 2s"*) check "the deadline message is printed" ok ;; *) check "the deadline message is printed" no ;; esac
case "$out2" in *"last status from"*": 404"*) check "the last status is printed" ok ;; *) check "the last status is printed" no ;; esac
case "$out2" in *"x-stub-header: yes"*) check "the response headers are printed" ok ;; *) check "the response headers are printed" no ;; esac
case "$out2" in *"dojo-stub: up but serving nothing"*) check "the Dojo log tail is printed on a 404 timeout" ok ;; *) check "the Dojo log tail is printed on a 404 timeout" no ;; esac
case "$out2" in *"a 404 here means"*) check "the 404 hint is printed" ok ;; *) check "the 404 hint is printed" no ;; esac


# A prerequisite check that fails must not leave a log directory behind. Its
# own TMPDIR: the failures above keep their logs on purpose.
mkdir -p "$ROOT/tmp-prereq" || exit 1
printf '#!/bin/sh\nexit 1\n' >"$STUBS/node"
out3="$(PATH="$STUBS:$PATH" TMPDIR="$ROOT/tmp-prereq" DOJO_PORT=39997 bash "$SCRIPT_DIR/e2e-local.sh" 2>&1)"
status3=$?
printf '#!/bin/sh\nexit 0\n' >"$STUBS/node"
if [ "$status3" -ne 0 ]; then check "a missing Playwright fails the script" ok; else check "a missing Playwright fails the script" no; fi
case "$out3" in *"Playwright is not installed"*) check "the message names the missing prerequisite" ok ;; *) check "the message names the missing prerequisite" no ;; esac
left="$(find "$ROOT/tmp-prereq" -maxdepth 1 -name 'cao-agui-e2e.*' | wc -l | tr -d ' ')"
if [ "$left" = 0 ]; then check "a failed prerequisite check leaves no log directory" ok; else check "a failed prerequisite check leaves no log directory" no; fi

# A TERM that reaches only e2e-local.sh while run-local.sh is starting a demo. Bash waits for run-local.sh to
# finish and then runs its trap, before RUN_DIR is set, so the demo that started fine must still be torn down,
# with the run directory run-local.sh printed. The script is copied next to a stub run-local.sh.
COPY="$ROOT/copy"
mkdir -p "$COPY/integrations/cli-agent-orchestrator/scripts" "$COPY/apps/dojo/e2e" "$ROOT/tmp-term" || exit 1
cp "$SCRIPT_DIR/e2e-local.sh" "$COPY/integrations/cli-agent-orchestrator/scripts/e2e-local.sh"
cat >"$COPY/integrations/cli-agent-orchestrator/scripts/run-local.sh" <<'RL'
#!/bin/sh
if [ "$1" = --down ]; then echo "$*" >>"$STUB_CALLS"; rm -rf "$2"; echo "demo torn down"; exit 0; fi
d="$(mktemp -d "$TMPDIR/cao-agui-run.XXXXXX")"
touch "$d/.cao-agui-run"
echo "$d" >"$STUB_RUNDIR"
: >"$STUB_STARTED"
sleep 2
printf 'RUN_DIR=%s\nCAO_URL=http://127.0.0.1:1\nSESSION=cao-stub\n' "$d"
RL
chmod +x "$COPY/integrations/cli-agent-orchestrator/scripts/run-local.sh"
printf '#!/bin/sh\nexec sleep 30\n' >"$STUBS/pnpm"
chmod +x "$STUBS/pnpm"
: >"$ROOT/term.calls"
PATH="$STUBS:$PATH" TMPDIR="$ROOT/tmp-term" DOJO_PORT=39996 STUB_CURL_MODE=up STUB_CALLS="$ROOT/term.calls" \
  STUB_RUNDIR="$ROOT/term.rundir" STUB_STARTED="$ROOT/term.started" \
  bash "$COPY/integrations/cli-agent-orchestrator/scripts/e2e-local.sh" >"$ROOT/term.out" 2>&1 &
term_pid=$!
n=0; while [ ! -e "$ROOT/term.started" ] && [ "$n" -lt 100 ]; do n=$((n + 1)); sleep 0.1; done
kill -TERM "$term_pid" 2>/dev/null
wait "$term_pid"; term_status=$?
term_dir="$(cat "$ROOT/term.rundir" 2>/dev/null)"
if [ -e "$ROOT/term.started" ]; then check "the stub run-local.sh was running when the TERM arrived" ok; else check "the stub run-local.sh was running when the TERM arrived" no; fi
if [ "$term_status" -eq 130 ]; then check "the script exits 130 on a TERM" ok; else check "the script exits 130 on a TERM" no; fi
if [ -n "$term_dir" ] && [ "$(cat "$ROOT/term.calls")" = "--down $term_dir" ]; then check "teardown was called once, with the run directory run-local.sh printed" ok; else check "teardown was called once, with the run directory run-local.sh printed" no; fi
if [ -n "$term_dir" ] && [ ! -e "$term_dir" ]; then check "the demo's run directory is gone" ok; else check "the demo's run directory is gone" no; fi
if [ -z "$(find "$ROOT/tmp-term" -name run-local.log)" ]; then check "run-local.log is removed after the successful teardown" ok; else check "run-local.log is removed after the successful teardown" no; fi
if ! pgrep -f "$COPY/integrations" >/dev/null 2>&1; then check "nothing of the copied script is left running" ok; else check "nothing of the copied script is left running" no; fi

if [ "$FAILS" -eq 0 ]; then echo "RESULT: PASS all"; else echo "RESULT: $FAILS failed"; echo "$out" | tail -15; echo "$out2" | tail -15; exit 1; fi
