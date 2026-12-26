#!/usr/bin/env bash
# Tests for run-local.sh against stub cao/cao-server/tmux/claude/curl. No network,
# no real agent. Run it directly:
#
#   integrations/cli-agent-orchestrator/scripts/run-local.test.sh
#
# Nothing here waits on timing: run-local.sh returns only after its server is
# up, so every check starts from a settled state.
#
# Written for bash 3.2, which is what macOS ships.
# shellcheck disable=SC2016 # stub bodies are deliberately single-quoted
set -u

# The scenarios name their ports; a CAO_PORT in the caller's environment must
# not change them. Each command below sets the one it needs (9898 or 9899).
unset CAO_PORT PORT

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_LOCAL="$SCRIPT_DIR/run-local.sh"
# Stop here if the fixture cannot be made: ROOT is what the EXIT trap deletes.
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/run-local-test.XXXXXX")" || { echo "cannot create a fixture directory" >&2; exit 1; }
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "no fixture directory" >&2; exit 1; }
ROOT="$(cd "$ROOT" && pwd -P)" || exit 1
STUBS="$ROOT/bin"
export TMPDIR="$ROOT/tmp"
# A throwaway HOME. run-local.sh records and restores one key of $HOME/.claude/settings.json, and this
# test must never look at the real one. world() empties TMPDIR, so HOME lives beside it.
export HOME="$ROOT/home"
mkdir -p "$STUBS" "$TMPDIR" "$HOME" || exit 1
export PATH="$STUBS:$PATH"
FAILS=0
# Every stub server records its pid here, outside TMPDIR, so no reset of the
# run directories (world) can lose track of one that ignored its stop.
STUB_PIDS="$ROOT/stub-pids"
export STUB_PIDS
: >"$STUB_PIDS"
# Whether a pid is gone. `kill -0` also succeeds for a zombie (a killed process
# whose parent has not reaped it yet), which is not running, so a pid with no
# `ps` state, or a state starting with Z, counts as gone.
pid_gone() {
  state="$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' ')"
  [ -z "$state" ] || [ "${state#Z}" != "$state" ]
}
# Wait, bounded (5 s in 0.1 s steps), until a pid is gone.
wait_gone() {
  n=0
  while ! pid_gone "$1" && [ "$n" -lt 50 ]; do n=$((n + 1)); sleep 0.1; done
  pid_gone "$1"
}
# A process start time, as run-local.sh reads one for the server it records.
proc_start() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }
# Stop every registered stub server, by pid only, never by pattern, and wait
# for each to be gone: SIGKILL is not instant. Each entry is "<pid> <start
# time>". A pid is signalled only if it is alive and its current start time
# equals the recorded one, so an entry whose process already exited, and whose
# pid may now belong to something else, is skipped.
reap_stubs() {
  while read -r p started; do
    [ -n "$p" ] || continue
    if pid_gone "$p"; then continue; fi
    if [ -z "$started" ] || [ "$(proc_start "$p")" != "$started" ]; then
      echo "run-local.test: pid $p is not ours, left alone" >&2
      continue
    fi
    kill -9 "$p" 2>/dev/null
    wait_gone "$p" || echo "run-local.test: stub $p did not exit" >&2
  done <"$STUB_PIDS"
  : >"$STUB_PIDS"
}
cleanup() {
  reap_stubs
  rm -rf "$ROOT"
}
trap cleanup EXIT

check() { # check <description> <command...>
  desc="$1"; shift
  if "$@"; then echo "PASS $desc"; else echo "FAIL $desc"; FAILS=$((FAILS + 1)); fi
}
# What CAO 2.5.5 and 2.6.0 do on every Claude Code launch: read $HOME/.claude/settings.json (an
# unreadable file counts as empty), set skipDangerousModePermissionPrompt to true, and write the
# file back with a two-space indent, keeping its mode (0600 for a new file).
cat >"$ROOT/cao-writes-key.mjs" <<'JS'
import fs from "node:fs";
import path from "node:path";
const file = path.join(process.env.HOME, ".claude", "settings.json");
let settings = {};
let mode = 0o600;
try { mode = fs.statSync(file).mode & 0o7777; settings = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
if (settings.skipDangerousModePermissionPrompt === true) process.exit(0);
settings.skipDangerousModePermissionPrompt = true;
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(settings, null, 2), { mode });
fs.chmodSync(file, mode);
JS
stub() { printf '#!/bin/sh\n%s\n' "$2" >"$STUBS/$1"; chmod +x "$STUBS/$1"; }
field() { sed -n "s/^$1=//p" "$2" | head -n 1; }

# A world where a "server" is a file named for its port. cao-server creates it
# and removes it on SIGTERM (unless it is told to ignore the stop); curl reports
# "connection refused" (7) for a port with no such file.
world() {
  reap_stubs
  rm -rf "${TMPDIR:?}"/* ; : >"$TMPDIR/cao.calls"; : >"$TMPDIR/tmux.calls"
  # launch registers the run's tmux session, plus "<session>-backup", a session
  # whose name merely starts with the run's.
  stub cao 'echo "$1 home=$CAO_HOME_DIR port=$CAO_API_PORT host=$CAO_API_HOST $*" >>"$TMPDIR/cao.calls"
[ "$1" = shutdown ] && [ -n "$STUB_SHUTDOWN_HANGS" ] && exec sleep 300
case "$1" in
  install) exit "${STUB_INSTALL_STATUS:-0}";;
  shutdown) [ -e "$TMPDIR/port.$CAO_API_PORT" ] || exit 1; exit 0;;   # like the real one: nothing to shut down without a server
  launch) name=""; prev=""; for a in "$@"; do [ "$prev" = --session-name ] && name="cao-$a"; prev="$a"; done
    printf "%s\n%s-backup\n" "$name" "$name" >>"$TMPDIR/tmux.sessions"
    node "'"$ROOT"'/cao-writes-key.mjs" || exit 9
    exit "${STUB_LAUNCH_STATUS:-0}";;
esac; exit 0'
  stub cao-server 'port=""; while [ $# -gt 0 ]; do [ "$1" = --port ] && port="$2"; shift; done
f="$TMPDIR/port.$port"
[ -n "$STUB_SERVER_FAILS" ] && { echo "boom: cannot bind" >&2; exit 1; }
[ -e "$f" ] && exit 1
if [ -n "$STUB_IGNORE_STOP" ]; then trap "" TERM; else trap "rm -f \"$f\"; exit 0" TERM; fi
touch "$f"
echo "$$ $(command -p ps -o lstart= -p $$ | sed "s/^ *//; s/ *$//")" >>"$STUB_PIDS"
while :; do sleep 1 & wait $!; done'
  # tmux models session matching: "=name" is exact; a bare name is an exact
  # match, else a unique prefix match, else it fails. kill-session removes the
  # session it matched.
  stub tmux 'echo "$@" >>"$TMPDIR/tmux.calls"
cmd="$1"; t=""; while [ $# -gt 0 ]; do [ "$1" = "-t" ] && t="$2"; shift; done
S="$TMPDIR/tmux.sessions"
[ -f "$S" ] || exit 1
case "$t" in
  =*) m="${t#=}"; grep -Fxq -- "$m" "$S" || exit 1;;
  *) if grep -Fxq -- "$t" "$S"; then m="$t"
     else [ "$(grep -c "^$t" "$S")" = 1 ] || exit 1; m="$(grep "^$t" "$S")"; fi;;
esac
if [ "$cmd" = kill-session ]; then grep -Fxv -- "$m" "$S" >"$S.new"; mv "$S.new" "$S"; fi
exit 0'
  stub claude 'exit 0'
  stub curl 'url=""; for a in "$@"; do case "$a" in http://*) url="$a";; esac; done
port="${url#http://127.0.0.1:}"; port="${port%%/*}"
[ -e "$TMPDIR/port.$port" ] || exit 7
case "$*" in *http_code*) printf 200;; esac
exit 0'
  unset STUB_SHUTDOWN_HANGS STUB_SERVER_FAILS STUB_IGNORE_STOP STUB_INSTALL_STATUS STUB_LAUNCH_STATUS
}
rundirs() { find "$TMPDIR" -maxdepth 1 -name "cao-agui-run.*"; }
# The permission bits of a file, on GNU and BSD stat. Separate assignments, so
# the first command's output can never be mixed into the second's. GNU stat
# reads `-f` as "filesystem status", so GNU's -c is tried first.
file_mode() {
  m="$(stat -c %a "$1" 2>/dev/null)" || m="$(stat -f %Lp "$1")"
  printf '%s' "$m"
}
server_alive() { kill -0 "$(cat "$1/server.pid")" 2>/dev/null; }

echo "== a run owns its directory, port and CAO state"
world
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/a.out" 2>&1; ra=$?
A_DIR="$(field RUN_DIR "$ROOT/a.out")"; A_SESSION="$(field SESSION "$ROOT/a.out")"
check "the run succeeded" test "$ra" -eq 0
check "it reports RUN_DIR, CAO_URL and SESSION" test -d "$A_DIR" -a "$(field CAO_URL "$ROOT/a.out")" = "http://127.0.0.1:9898" -a -n "$A_SESSION"
check "install ran against the run's own CAO home and port" grep -q "^install home=$A_DIR/home port=9898" "$TMPDIR/cao.calls"
check "launch ran against the run's own CAO home and port" grep -q "^launch home=$A_DIR/home port=9898" "$TMPDIR/cao.calls"
check "launch passed DISABLE_AUTOUPDATER=1 to the agent with --env" grep -q "^launch .* --env DISABLE_AUTOUPDATER=1 " "$TMPDIR/cao.calls"
check "the session name is unique to the run" test "$A_SESSION" != "cao-agui-demo"

echo "== a second run on the taken port refuses and leaves the first alone"
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/b.out" 2>&1; rb=$?
check "the second run refused" test "$rb" -ne 0
check "it says the port is in use" grep -q "port 9898 is already in use" "$ROOT/b.out"
check "the first run is untouched" server_alive "$A_DIR"
check "no second run directory was made" test "$(rundirs | wc -l | tr -d ' ')" = 1

echo "== two runs on different ports; --down stops only its own"
CAO_PORT=9899 "$RUN_LOCAL" >"$ROOT/c.out" 2>&1; rc=$?
C_DIR="$(field RUN_DIR "$ROOT/c.out")"; C_SESSION="$(field SESSION "$ROOT/c.out")"
check "the second run on its own port succeeded" test "$rc" -eq 0
check "the runs have different directories and sessions" test "$A_DIR" != "$C_DIR" -a "$A_SESSION" != "$C_SESSION"
: >"$TMPDIR/tmux.calls"
"$RUN_LOCAL" --down "$A_DIR" >"$ROOT/d.out" 2>&1; rd=$?
check "--down of the first run succeeded" test "$rd" -eq 0
check "the first run's directory and server are gone" test ! -e "$A_DIR" -a ! -e "$TMPDIR/port.9898"
check "the other run's server and directory are untouched" test -d "$C_DIR" -a -e "$TMPDIR/port.9899"
check "tmux was only asked about the first run's session, exactly" test "$(grep -c . "$TMPDIR/tmux.calls")" -ge 1 -a -z "$(grep -v -- "-t =$A_SESSION\$" "$TMPDIR/tmux.calls")"
"$RUN_LOCAL" --down "$C_DIR" >/dev/null 2>&1

echo "== PORT is honoured when CAO_PORT is not set, and CAO_PORT wins when both are"
PORT=9899 "$RUN_LOCAL" >"$ROOT/p.out" 2>&1; rp=$?
P_DIR="$(field RUN_DIR "$ROOT/p.out")"
check "a run with only PORT succeeded" test "$rp" -eq 0
check "it used PORT" test "$(field CAO_URL "$ROOT/p.out")" = "http://127.0.0.1:9899" -a -e "$TMPDIR/port.9899"
"$RUN_LOCAL" --down "$P_DIR" >/dev/null 2>&1
PORT=9899 CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/q.out" 2>&1; rq=$?
Q_DIR="$(field RUN_DIR "$ROOT/q.out")"
check "a run with both succeeded" test "$rq" -eq 0
check "CAO_PORT won" test "$(field CAO_URL "$ROOT/q.out")" = "http://127.0.0.1:9898"
"$RUN_LOCAL" --down "$Q_DIR" >/dev/null 2>&1

echo "== the workdir is inside the run dir, so --down under another TMPDIR removes it"
world
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/w.out" 2>&1
W_DIR="$(field RUN_DIR "$ROOT/w.out")"
W_WORK="$(cat "$W_DIR/workdir")"
check "the recorded workdir is a directory inside the run dir" test "$W_WORK" = "$W_DIR/work" -a -d "$W_WORK"
check "the workdir turns off Claude Code's notification, with exactly that one setting" test "$(cat "$W_WORK/.claude/settings.local.json")" = '{"preferredNotifChannel":"notifications_disabled"}'
mkdir "$ROOT/other-tmp"
TMPDIR="$ROOT/other-tmp" "$RUN_LOCAL" --down "$W_DIR" >"$ROOT/w2.out" 2>&1; rw=$?
check "--down under a different TMPDIR succeeded" test "$rw" -eq 0
check "the run dir and the workdir are both gone" test ! -e "$W_DIR" -a ! -e "$W_WORK"
check "the notification setting went away with the run dir" test ! -e "$W_WORK/.claude/settings.local.json"

echo "== --down refuses a directory that is not a run directory"
world
mkdir "$TMPDIR/not-a-run"; echo keep >"$TMPDIR/not-a-run/file"
"$RUN_LOCAL" --down "$TMPDIR/not-a-run" >"$ROOT/e.out" 2>&1; re=$?
check "it refused" test "$re" -ne 0
check "the directory is intact" test -f "$TMPDIR/not-a-run/file"

echo "== a server that ignores the stop: --down fails and keeps its pid file"
world
CAO_PORT=9898 STUB_IGNORE_STOP=1 "$RUN_LOCAL" >"$ROOT/f.out" 2>&1; rf=$?
F_DIR="$(field RUN_DIR "$ROOT/f.out")"
check "start succeeded" test "$rf" -eq 0
CAO_STOP_TIMEOUT=2 "$RUN_LOCAL" --down "$F_DIR" >"$ROOT/f2.out" 2>&1; rf2=$?
check "--down failed" test "$rf2" -ne 0
check "--down did not claim success" test -z "$(grep 'demo torn down' "$ROOT/f2.out")"
check "server.pid and the run directory were kept" test -f "$F_DIR/server.pid"
kill -9 "$(cat "$F_DIR/server.pid")" 2>/dev/null; rm -f "$TMPDIR/port.9898"
"$RUN_LOCAL" --down "$F_DIR" >"$ROOT/f3.out" 2>&1; rf3=$?
check "--down succeeds once the server is gone" test "$rf3" -eq 0
check "the run directory is removed after the retry" test ! -e "$F_DIR"

echo "== startup rollback: install fails, server ignores the stop"
world
CAO_PORT=9898 STUB_IGNORE_STOP=1 STUB_INSTALL_STATUS=3 CAO_STOP_TIMEOUT=2 "$RUN_LOCAL" >"$ROOT/g.out" 2>&1; rg=$?
G_DIR="$(rundirs | head -n 1)"
check "the original install status is the exit status" test "$rg" -eq 3
check "the pid file was kept because the server did not exit" test -f "$G_DIR/server.pid"
check "it says how to retry" grep -q "run-local.sh --down\|--down $G_DIR" "$ROOT/g.out"
kill -9 "$(cat "$G_DIR/server.pid")" 2>/dev/null

echo "== startup rollback: install fails, server stops normally"
world
CAO_PORT=9898 STUB_INSTALL_STATUS=3 "$RUN_LOCAL" >"$ROOT/h.out" 2>&1; rh=$?
check "the original install status is the exit status" test "$rh" -eq 3
check "no run directory and no server remain" test -z "$(rundirs)" -a ! -e "$TMPDIR/port.9898"

echo "== failed launch: the exact tmux session is stopped, a similarly named one is not"
world
CAO_PORT=9898 STUB_LAUNCH_STATUS=1 "$RUN_LOCAL" >"$ROOT/i.out" 2>&1; ri=$?
check "the run failed" test "$ri" -ne 0
check "tmux kill-session used an exact =target" grep -Eq '^kill-session -t =cao-agui-demo-[A-Za-z0-9]+$' "$TMPDIR/tmux.calls"
check "the run's session was removed" test "$(grep -cv -- '-backup$' "$TMPDIR/tmux.sessions")" = 0
check "the -backup session is still there" test "$(grep -c -- '-backup$' "$TMPDIR/tmux.sessions")" = 1
check "no run directory remains" test -z "$(rundirs)"

echo "== --down when the run's session is already gone: a name-prefixed session survives"
world
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/k.out" 2>&1
K_DIR="$(field RUN_DIR "$ROOT/k.out")"; K_SESSION="$(field SESSION "$ROOT/k.out")"
grep -Fxv -- "$K_SESSION" "$TMPDIR/tmux.sessions" >"$TMPDIR/tmux.sessions.new"; mv "$TMPDIR/tmux.sessions.new" "$TMPDIR/tmux.sessions"
"$RUN_LOCAL" --down "$K_DIR" >"$ROOT/k2.out" 2>&1; rk=$?
check "--down succeeded" test "$rk" -eq 0
check "the -backup session was not killed" grep -Fxq -- "$K_SESSION-backup" "$TMPDIR/tmux.sessions"
check "it asked tmux for the exact name" grep -Fq -- "-t =$K_SESSION" "$TMPDIR/tmux.calls"

echo "== process identity: a pid with a different start time is not ours"
world
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/m.out" 2>&1
M_DIR="$(field RUN_DIR "$ROOT/m.out")"
M_PID="$(cat "$M_DIR/server.pid")"
check "the start time was recorded with the pid" test -s "$M_DIR/server.start"
real_start="$(cat "$M_DIR/server.start")"
echo "Mon Jan  1 00:00:00 2001" >"$M_DIR/server.start"
"$RUN_LOCAL" --down "$M_DIR" >"$ROOT/m2.out" 2>&1; rm_=$?
check "--down refused" test "$rm_" -ne 0
check "it says the pid is not the server this run started" grep -q "not the cao-server this run started" "$ROOT/m2.out"
check "the other process was not signalled" kill -0 "$M_PID"
check "the run directory was kept" test -d "$M_DIR"
echo "$real_start" >"$M_DIR/server.start"
"$RUN_LOCAL" --down "$M_DIR" >"$ROOT/m3.out" 2>&1; rm3=$?
check "with the real start time --down stops it" test "$rm3" -eq 0 -a ! -e "$M_DIR"

echo "== a cao shutdown that never returns is bounded"
world
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/n.out" 2>&1
N_DIR="$(field RUN_DIR "$ROOT/n.out")"; N_SESSION="$(field SESSION "$ROOT/n.out")"
STUB_SHUTDOWN_HANGS=1 CAO_SHUTDOWN_TIMEOUT=2 "$RUN_LOCAL" --down "$N_DIR" >"$ROOT/n2.out" 2>&1 &
npid=$!
waited=0
while kill -0 "$npid" 2>/dev/null && [ "$waited" -lt 30 ]; do waited=$((waited + 1)); sleep 1; done
if kill -0 "$npid" 2>/dev/null; then kill -9 "$npid" 2>/dev/null; hung=1; else hung=0; fi
wait "$npid" 2>/dev/null; rn=$?
check "--down returned instead of hanging" test "$hung" -eq 0
check "--down still succeeded" test "$rn" -eq 0
check "the exact tmux session fallback still ran" grep -Fq -- "kill-session -t =$N_SESSION" "$TMPDIR/tmux.calls"
check "the server was stopped and the run removed" test ! -e "$N_DIR" -a ! -e "$TMPDIR/port.9898"

echo "== teardown ignores an inherited CAO_API_HOST"
world
CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/h.out" 2>&1
H_DIR="$(field RUN_DIR "$ROOT/h.out")"
: >"$TMPDIR/cao.calls"
CAO_API_HOST=other-host.invalid "$RUN_LOCAL" --down "$H_DIR" >"$ROOT/h2.out" 2>&1; rh=$?
check "--down succeeded" test "$rh" -eq 0
check "cao shutdown ran" grep -q "^shutdown " "$TMPDIR/cao.calls"
check "cao shutdown was pointed at 127.0.0.1, not the inherited host" grep -q "^shutdown .* host=127.0.0.1 " "$TMPDIR/cao.calls"
check "the inherited host never reached any cao call" test -z "$(grep 'other-host' "$TMPDIR/cao.calls")"

echo "== server fails to start: its log is printed and kept"
world
CAO_PORT=9898 STUB_SERVER_FAILS=1 CAO_START_TIMEOUT=3 "$RUN_LOCAL" >"$ROOT/j.out" 2>&1; rj=$?
check "the run failed" test "$rj" -ne 0
check "the log tail is printed" grep -q "boom: cannot bind" "$ROOT/j.out"
kept="$(sed -n 's/^run-local: full server log kept at //p' "$ROOT/j.out")"
check "the message names a retained log" test -n "$kept"
check "the retained log has the error" grep -q "boom: cannot bind" "$kept"
check "its name is random, not derived from the session" test -n "$(printf '%s' "$kept" | grep -E 'cao-agui-server-log\.[A-Za-z0-9]{6}$')"
check "it is private to the user" test "$(file_mode "$kept")" = 600
check "the run directory was removed" test -z "$(rundirs)"

echo "== file_mode works with BSD stat and with a GNU-like stat"
modefile="$ROOT/mode-probe"; : >"$modefile"; chmod 640 "$modefile"
check "BSD stat (the real one here, if this is macOS)" test "$(file_mode "$modefile")" = 640
# A GNU-like stat: -f is filesystem status (it treats a '%Lp' operand as a file
# name that does not exist and prints filesystem info for the real file), and
# -c FORMAT prints the mode.
mkdir "$ROOT/gnu"
cat >"$ROOT/gnu/stat" <<'GNU'
#!/bin/sh
if [ "$1" = "-f" ]; then
  shift
  for f in "$@"; do
    if [ -e "$f" ]; then echo "  File: \"$f\""; echo "    ID: 0 Namelen: 255 Type: ext2/ext3"
    else echo "stat: cannot read file system information for '$f': No such file or directory" >&2; rc=1; fi
  done
  exit "${rc:-0}"
fi
if [ "$1" = "-c" ]; then
  case "$2" in %a)
    mode="$(/usr/bin/stat -c %a "$3" 2>/dev/null)" || mode="$(/usr/bin/stat -f %Lp "$3")" || exit $?
    printf '%s\n' "$mode"; exit 0;;
  esac
fi
echo "stat: invalid option" >&2; exit 1
GNU
chmod +x "$ROOT/gnu/stat"
check "GNU-like stat gives just the mode" test "$(PATH="$ROOT/gnu:$PATH" file_mode "$modefile")" = 640
# What made `stat -f %Lp F || stat -c %a F` wrong on GNU: its `-f` call does not
# fail cleanly, it prints filesystem info for F (and errors on the %Lp operand).
check "on GNU, stat -f prints filesystem info, not a mode" test -n "$(PATH="$ROOT/gnu:$PATH" stat -f %Lp "$modefile" 2>/dev/null | grep 'Namelen')"

echo "== a stub server that ignores its stop is still reaped after a failed teardown and a reset"
world
CAO_PORT=9898 STUB_IGNORE_STOP=1 "$RUN_LOCAL" >"$ROOT/r.out" 2>&1
R_DIR="$(field RUN_DIR "$ROOT/r.out")"
R_PID="$(tail -n 1 "$STUB_PIDS" | cut -d ' ' -f 1)"
CAO_STOP_TIMEOUT=1 "$RUN_LOCAL" --down "$R_DIR" >"$ROOT/r2.out" 2>&1; rr=$?
check "the teardown failed" test "$rr" -ne 0
check "the stub server is still running" kill -0 "$R_PID"
world
check "the reset reaped it although its run directory is gone" test ! -e "$R_DIR"
check "no stub server is left after the reset" pid_gone "$R_PID"
CAO_PORT=9898 STUB_IGNORE_STOP=1 "$RUN_LOCAL" >"$ROOT/r3.out" 2>&1
R2_PID="$(tail -n 1 "$STUB_PIDS" | cut -d ' ' -f 1)"
rm -rf "${TMPDIR:?}"/*
reap_stubs
check "the EXIT-path reaper stops it after its run directory was deleted" pid_gone "$R2_PID"

echo "== the reaper signals a pid only when its start time matches the recorded one"
world
sleep 300 &
U_PID=$!
printf '%s %s\n' "$U_PID" "Thu Jan  1 00:00:00 1970" >"$STUB_PIDS"
reap_stubs 2>"$ROOT/u.err"
check "an unrelated live process with a wrong recorded start time is left alone" kill -0 "$U_PID"
check "the reaper said it was not ours" grep -q "not ours" "$ROOT/u.err"
printf '%s %s\n' "$U_PID" "$(proc_start "$U_PID")" >"$STUB_PIDS"
reap_stubs
check "the same pid with its true start time is stopped" pid_gone "$U_PID"
wait "$U_PID" 2>/dev/null

# A run dir whose server is the stub, started by a parent that then becomes
# `sleep` and never waits, so the server stays a zombie once it exits (as under
# a container PID 1 that does not reap). `world` cannot make one: run-local.sh
# exits, and its server is reparented and reaped.
zombie_run() { # zombie_run <port> -> sets Z_DIR, Z_PID
  Z_DIR="$TMPDIR/cao-agui-run.zombie$1"
  mkdir "$Z_DIR" && touch "$Z_DIR/.cao-agui-run" && echo "$1" >"$Z_DIR/port"
  sh -c '"$1" --port "$2" & echo $! >"$3"; exec sleep 300' _ "$STUBS/cao-server" "$1" "$Z_DIR/server.pid" &
  zp=$!
  n=0
  while { [ ! -s "$Z_DIR/server.pid" ] || [ ! -e "$TMPDIR/port.$1" ]; } && [ "$n" -lt 50 ]; do n=$((n + 1)); sleep 0.1; done
  printf '%s %s\n' "$zp" "$(proc_start "$zp")" >>"$STUB_PIDS"
  Z_PID="$(cat "$Z_DIR/server.pid")"
  proc_start "$Z_PID" >"$Z_DIR/server.start"
}
is_zombie() { [ "$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' ' | cut -c1)" = Z ]; }

echo "== a server that becomes a zombie after the stop counts as stopped"
world
zombie_run 9897
CAO_STOP_TIMEOUT=2 "$RUN_LOCAL" --down "$Z_DIR" >"$ROOT/z.out" 2>&1; rz=$?
check "--down succeeded" test "$rz" -eq 0
check "the run directory was removed" test ! -e "$Z_DIR"
check "the server was a zombie, not reaped (the case under test)" is_zombie "$Z_PID"

echo "== a server that is already a zombie at --down counts as stopped"
world
zombie_run 9896
kill "$Z_PID"
n=0; while ! is_zombie "$Z_PID" && [ "$n" -lt 50 ]; do n=$((n + 1)); sleep 0.1; done
check "the server is a zombie before --down" is_zombie "$Z_PID"
CAO_STOP_TIMEOUT=2 "$RUN_LOCAL" --down "$Z_DIR" >"$ROOT/z2.out" 2>&1; rz2=$?
check "--down succeeded" test "$rz2" -eq 0
check "the run directory was removed" test ! -e "$Z_DIR"

# ---- startup interrupted between the server's launch and its record -----------------------------
# A `ps` that, the first time run-local.sh asks it for a start time, either fails (so the start time is
# never recorded), or makes a directory named server.pid (so the pid cannot be recorded next), or
# signals the script. Every other call goes to the real ps.
mkdir -p "$ROOT/psbin"
cat >"$ROOT/psbin/ps" <<'PS'
#!/bin/sh
case "$*" in *lstart=*)
  if [ ! -e "$TMPDIR/ps.once" ] && { [ -n "$STUB_PS_BREAK" ] || [ -n "$STUB_PS_SIGNAL" ]; }; then
    : >"$TMPDIR/ps.once"
    [ "$STUB_PS_BREAK" = start ] && exit 1
    if [ "$STUB_PS_BREAK" = pid ]; then for d in "$TMPDIR"/cao-agui-run.*; do mkdir "$d/server.pid"; done; fi
    if [ -n "$STUB_PS_SIGNAL" ]; then
      n=0; while [ ! -s "$STUB_SCRIPT_PID_FILE" ] && [ "$n" -lt 50 ]; do n=$((n + 1)); sleep 0.1; done
      kill -"$STUB_PS_SIGNAL" "$(cat "$STUB_SCRIPT_PID_FILE")"
    fi
  fi;;
esac
if [ -x /bin/ps ]; then exec /bin/ps "$@"; else exec /usr/bin/ps "$@"; fi
PS
chmod +x "$ROOT/psbin/ps"

for broken in start pid; do
  echo "== startup: recording the $broken fails after the server was launched; the server is stopped, nothing is left"
  world; reset_home 2>/dev/null || { rm -rf "$HOME"; mkdir -p "$HOME"; }
  PATH="$ROOT/psbin:$PATH" STUB_PS_BREAK="$broken" CAO_PORT=9898 "$RUN_LOCAL" >"$ROOT/ib.out" 2>&1; rib=$?
  ib_pid="$(tail -n 1 "$STUB_PIDS" | cut -d ' ' -f 1)"
  check "the run failed" test "$rib" -ne 0
  check "the server this run launched is gone" pid_gone "$ib_pid"
  check "its port is free again" test ! -e "$TMPDIR/port.9898"
  check "no run directory is left behind" test -z "$(rundirs)"
done

# A job started with `&`, or under nohup, inherits SIGINT or SIGHUP as ignored, and a shell cannot trap a
# signal that was ignored when it started. python3 puts the default handling back, then becomes the script
# (same pid), so these cases behave as they do for a script started from a terminal.
default_signals() {
  exec python3 -c 'import os, signal, sys
for s in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
    signal.signal(s, signal.SIG_DFL)
os.execvp(sys.argv[1], sys.argv[1:])' "$@"
}
for sig in INT TERM HUP; do
  echo "== startup: SIG$sig arrives while the server is being handed over; it is held, then everything is stopped"
  world; rm -rf "$HOME"; mkdir -p "$HOME"
  : >"$ROOT/script.pid"
  PATH="$ROOT/psbin:$PATH" STUB_PS_SIGNAL="$sig" STUB_SCRIPT_PID_FILE="$ROOT/script.pid" CAO_PORT=9898 default_signals "$RUN_LOCAL" >"$ROOT/is.out" 2>&1 &
  echo $! >"$ROOT/script.pid"
  wait "$!"; ris=$?
  is_pid="$(tail -n 1 "$STUB_PIDS" | cut -d ' ' -f 1)"
  check "the run ended with 130" test "$ris" -eq 130
  check "the server it launched is gone" pid_gone "$is_pid"
  check "its port is free again" test ! -e "$TMPDIR/port.9898"
  check "no run directory is left behind" test -z "$(rundirs)"
done

# ---- the Claude Code setting that CAO's provider changes ($HOME/.claude/settings.json) ----------
SETTINGS="$HOME/.claude/settings.json"
KEYNAME=skipDangerousModePermissionPrompt
HELPER="$SCRIPT_DIR/claude-skip-prompt.mjs"
key_now() { node "$HELPER" key "$SETTINGS"; }
reset_home() { rm -rf "$HOME"; mkdir -p "$HOME"; }
up() { # up <port>: start a demo, set UP_DIR
  CAO_PORT="$1" "$RUN_LOCAL" >"$ROOT/up.out" 2>&1; UP_RC=$?
  UP_DIR="$(field RUN_DIR "$ROOT/up.out")"
}
down() { "$RUN_LOCAL" --down "$1" >"$ROOT/down.out" 2>&1; DOWN_RC=$?; }

echo "== setting: no settings file before; the run says so, then --down removes the file CAO made"
world; reset_home
up 9898
check "the run said it will change the setting" grep -q "note: CAO 2.5.5 and 2.6.0 set $KEYNAME in $SETTINGS" "$ROOT/up.out"
check "CAO's launch created the file with the key true" test "$(key_now)" = true
check "the record holds the key's state and not the file" test "$(cat "$UP_DIR/claude-setting.before")" = "{\"path\":\"$SETTINGS\",\"state\":\"no-file\"}"
down "$UP_DIR"
check "--down succeeded" test "$DOWN_RC" -eq 0
check "it removed the settings file the demo created" test ! -e "$SETTINGS"
check "the run directory is gone" test ! -e "$UP_DIR"

echo "== setting: a file without the key; only the key goes, the rest stays, the mode stays"
world; reset_home; mkdir -p "$HOME/.claude"
printf '%s' '{"model":"haiku","env":{"A":"1"},"2":"x","1":"y"}' >"$SETTINGS"; chmod 640 "$SETTINGS"
up 9898
check "the key is true during the run" test "$(key_now)" = true
cp "$SETTINGS" "$ROOT/during.json"
down "$UP_DIR"
check "--down succeeded" test "$DOWN_RC" -eq 0
check "the file is what CAO left, minus the key, byte for byte" test "$(cat "$SETTINGS")" = "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));delete s.skipDangerousModePermissionPrompt;process.stdout.write(JSON.stringify(s,null,2))' "$ROOT/during.json")"
check "the key is gone" test "$(key_now)" = no-key
check "the mode is kept" test "$(file_mode "$SETTINGS")" = 640
check "the other settings are as before" test "$(node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))))' "$SETTINGS")" = '{"1":"y","2":"x","model":"haiku","env":{"A":"1"}}'
check "no temp file was left in ~/.claude" test "$(ls -A "$HOME/.claude")" = settings.json

echo "== setting: key true before; the file is not written at all"
world; reset_home; mkdir -p "$HOME/.claude"
printf '{\n    "model":   "haiku",\n    "%s": true\n}\n' "$KEYNAME" >"$SETTINGS"
cp "$SETTINGS" "$ROOT/orig.json"; touch -t 200001010000 "$SETTINGS"; before_m="$(file_mode "$SETTINGS")"
up 9898; down "$UP_DIR"
check "--down succeeded" test "$DOWN_RC" -eq 0
check "the file is byte for byte as it was" cmp -s "$SETTINGS" "$ROOT/orig.json"
check "its modification time was not touched" test -n "$(find "$SETTINGS" ! -newermt '2001-01-01')"
check "its mode is the same" test "$(file_mode "$SETTINGS")" = "$before_m"

echo "== setting: key false before; it goes back to false"
world; reset_home; mkdir -p "$HOME/.claude"
printf '%s' "{\"$KEYNAME\":false,\"model\":\"haiku\"}" >"$SETTINGS"
up 9898
check "the key is true during the run" test "$(key_now)" = true
down "$UP_DIR"
check "--down succeeded" test "$DOWN_RC" -eq 0
check "the key is false again" test "$(key_now)" = false
check "the other setting is unchanged" test "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).model)' "$SETTINGS")" = haiku

echo "== setting: changes made during the run"
world; reset_home; mkdir -p "$HOME/.claude"
printf '%s' '{"model":"haiku"}' >"$SETTINGS"
up 9898
node -e 'const fs=require("fs"),f=process.argv[1],s=JSON.parse(fs.readFileSync(f,"utf8"));s.theme="dark";s.model="opus";fs.writeFileSync(f,JSON.stringify(s,null,2))' "$SETTINGS"
down "$UP_DIR"
check "a setting added and one changed during the run both stay, only the key goes" test "$(node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))))' "$SETTINGS")" = '{"model":"opus","theme":"dark"}'
world; reset_home; mkdir -p "$HOME/.claude"
printf '%s' '{"model":"haiku"}' >"$SETTINGS"
up 9898
node -e 'const fs=require("fs"),f=process.argv[1],s=JSON.parse(fs.readFileSync(f,"utf8"));s.skipDangerousModePermissionPrompt=false;fs.writeFileSync(f,JSON.stringify(s,null,2))' "$SETTINGS"
cp "$SETTINGS" "$ROOT/user-set.json"
down "$UP_DIR"
check "a key the user set to false during the run is left as false" cmp -s "$SETTINGS" "$ROOT/user-set.json"
world; reset_home; mkdir -p "$HOME/.claude"
printf '%s' '{"model":"haiku"}' >"$SETTINGS"
up 9898
printf '%s' '{"model":"haiku"}' >"$SETTINGS"
down "$UP_DIR"
check "a key the user removed during the run is not put back" test "$(cat "$SETTINGS")" = '{"model":"haiku"}'

echo "== setting: a file CAO would overwrite stops the demo before it starts"
for bad in '{not json' '' '[1]'; do
  world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' "$bad" >"$SETTINGS"
  up 9898
  check "refused for '$bad'" test "$UP_RC" -ne 0
  check "it says why" grep -q "would replace it with a file holding only $KEYNAME (CAO issue 1781)" "$ROOT/up.out"
  check "the file was not touched" test "$(cat "$SETTINGS")" = "$bad"
  check "no cao launch ran, no run directory or server is left" test -z "$(grep '^launch' "$TMPDIR/cao.calls")" -a -z "$(rundirs)" -a ! -e "$TMPDIR/port.9898"
done
world; reset_home; mkdir -p "$HOME/.claude"; printf '{}' >"$SETTINGS"; chmod 000 "$SETTINGS"
up 9898
chmod 600 "$SETTINGS"
check "an unreadable file is refused too" test "$UP_RC" -ne 0 -a -z "$(rundirs)"

echo "== setting: the file becomes invalid during the run; --down leaves it, says how to fix it, keeps the run"
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
up 9898
printf '%s' '{broken' >"$SETTINGS"
down "$UP_DIR"
check "--down failed" test "$DOWN_RC" -ne 0
check "the file is untouched" test "$(cat "$SETTINGS")" = '{broken'
check "it prints the one line to fix by hand" grep -q "delete the line \"$KEYNAME\": true from $SETTINGS" "$ROOT/down.out"
check "it says how to retry" grep -qF -- "--down $UP_DIR' again" "$ROOT/down.out"
check "the server is stopped but the run directory is kept" test -d "$UP_DIR" -a ! -e "$TMPDIR/port.9898"
printf '%s' "{\"model\":\"haiku\",\"$KEYNAME\":true}" >"$SETTINGS"
down "$UP_DIR"
check "once the file is valid --down finishes and removes the key" test "$DOWN_RC" -eq 0 -a "$(key_now)" = no-key -a ! -e "$UP_DIR"

echo "== setting: a run that fails to start puts the setting back"
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
CAO_PORT=9898 STUB_INSTALL_STATUS=3 "$RUN_LOCAL" >"$ROOT/fail.out" 2>&1
check "the setting file has no key" test "$(key_now)" = no-key
check "its other content is unchanged" test "$(node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))))' "$SETTINGS")" = '{"model":"haiku"}'
world; reset_home
CAO_PORT=9898 STUB_LAUNCH_STATUS=1 "$RUN_LOCAL" >"$ROOT/fail2.out" 2>&1
check "a failed launch that already wrote the key leaves no settings file behind" test ! -e "$SETTINGS"

echo "== setting: two demos at once"
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
up 9898; D1="$UP_DIR"
up 9899; D2="$UP_DIR"
check "the second demo saw the key already true" grep -q '"raw":"true"' "$D2/claude-setting.before"
down "$D1"
check "the first demo stopped, and the key is still true for the second" test "$DOWN_RC" -eq 0 -a "$(key_now)" = true
check "it said another demo will put it back" grep -q "another demo is still running" "$ROOT/down.out"
check "the second demo now holds the original state" grep -q '"state":"no-key"' "$D2/claude-setting.before"
down "$D2"
check "the second demo's stop puts it back" test "$DOWN_RC" -eq 0 -a "$(key_now)" = no-key
check "the settings are as before" test "$(cat "$SETTINGS" | tr -d ' \n')" = '{"model":"haiku"}'
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
up 9898; D1="$UP_DIR"
up 9899; D2="$UP_DIR"
down "$D2"
check "the later demo stops first: the key stays for the first" test "$DOWN_RC" -eq 0 -a "$(key_now)" = true
down "$D1"
check "the first demo's stop puts it back" test "$DOWN_RC" -eq 0 -a "$(key_now)" = no-key
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' "{\"$KEYNAME\":false}" >"$SETTINGS"
up 9898; D1="$UP_DIR"
up 9899; D2="$UP_DIR"
down "$D1"; down "$D2"
check "the original value false comes back after two demos" test "$(key_now)" = false
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' "{\"$KEYNAME\":true,\"model\":\"haiku\"}" >"$SETTINGS"
up 9898; D1="$UP_DIR"
up 9899; D2="$UP_DIR"
down "$D1"; down "$D2"
check "a key that was true stays true after two demos" test "$(key_now)" = true

# Two demos with different HOMEs but the same TMPDIR. Each looks after its own settings file, so a
# demo on the other home does not count as "another demo" and never gets this one's record.
HOME_B="$ROOT/home-b"
SETTINGS_B="$HOME_B/.claude/settings.json"
key_b() { node "$HELPER" key "$SETTINGS_B"; }
reset_home_b() { rm -rf "$HOME_B"; mkdir -p "$HOME_B/.claude"; }
# two_homes_case <no-key|true>: home B's key before its demo starts.
two_homes_case() {
  echo "== setting: two demos on different homes, home B's key $1 before; each puts back its own file"
  world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
  reset_home_b
  if [ "$1" = true ]; then printf '%s' "{\"$KEYNAME\":true,\"model\":\"b\"}" >"$SETTINGS_B"
  else printf '%s' '{"model":"b"}' >"$SETTINGS_B"; fi
  up 9898; DA="$UP_DIR"
  HOME="$HOME_B" up 9899; DB="$UP_DIR"
  check "both demos run, both keys are true" test -n "$DA" -a -n "$DB" -a "$(key_now)" = true -a "$(key_b)" = true
  cp "$DB/claude-setting.before" "$ROOT/b-record.before"
  down "$DA"
  check "home A's demo stopped and put its key back at once" test "$DOWN_RC" -eq 0 -a ! -e "$DA" -a "$(key_now)" = no-key
  check "home A's other settings are as before" test "$(tr -d ' \n' <"$SETTINGS")" = '{"model":"haiku"}'
  check "it did not defer to the demo on home B" test -z "$(grep 'another demo is still running' "$ROOT/down.out")"
  check "home B's record is unchanged" cmp -s "$DB/claude-setting.before" "$ROOT/b-record.before"
  check "home B's record still names home B's file" grep -qF "\"path\":\"$SETTINGS_B\"" "$DB/claude-setting.before"
  check "home B's key is still true" test "$(key_b)" = true
  HOME="$HOME_B" down "$DB"
  check "home B's demo stopped" test "$DOWN_RC" -eq 0 -a ! -e "$DB"
  if [ "$1" = true ]; then
    check "home B's key, true before, stays true" test "$(key_b)" = true
  else
    check "home B's key is put back" test "$(key_b)" = no-key -a "$(tr -d ' \n' <"$SETTINGS_B")" = '{"model":"b"}'
  fi
  check "home A's file is still restored" test "$(key_now)" = no-key
}
two_homes_case no-key
two_homes_case true

echo "== setting: two demos on home A and one on home B; the hand-over stays between the home A demos"
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
reset_home_b; printf '%s' '{"model":"b"}' >"$SETTINGS_B"
up 9898; DA1="$UP_DIR"
HOME="$HOME_B" up 9899; DB="$UP_DIR"
up 9900; DA2="$UP_DIR"
cp "$DB/claude-setting.before" "$ROOT/b-record.before"
down "$DA1"
check "the first home A demo stopped and left the key to the second" test "$DOWN_RC" -eq 0 -a ! -e "$DA1" -a "$(key_now)" = true
check "it said another demo is still running" grep -q "another demo is still running" "$ROOT/down.out"
check "the second home A demo now holds the original state" grep -q '"state":"no-key"' "$DA2/claude-setting.before"
check "home B's record is unchanged" cmp -s "$DB/claude-setting.before" "$ROOT/b-record.before"
HOME="$HOME_B" down "$DB"
check "home B's demo put its own key back" test "$DOWN_RC" -eq 0 -a "$(key_b)" = no-key -a "$(key_now)" = true
down "$DA2"
check "the last home A demo put home A's key back" test "$DOWN_RC" -eq 0 -a "$(key_now)" = no-key

echo "== setting: two demos on one home, one of them through a symlink to it; they still hand over"
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' '{"model":"haiku"}' >"$SETTINGS"
rm -f "$ROOT/home-link"; ln -s "$HOME" "$ROOT/home-link"
up 9898; D1="$UP_DIR"
HOME="$ROOT/home-link" up 9899; D2="$UP_DIR"
down "$D1"
check "the first demo left the key to the one on the linked home" test "$DOWN_RC" -eq 0 -a "$(key_now)" = true
check "it said another demo is still running" grep -q "another demo is still running" "$ROOT/down.out"
HOME="$ROOT/home-link" down "$D2"
check "the demo on the linked home put the key back" test "$DOWN_RC" -eq 0 -a "$(key_now)" = no-key
rm -f "$ROOT/home-link"

# A node that fails once, for the hand-over call only; every other call goes to the real node.
mkdir -p "$ROOT/nodebin"
REAL_NODE="$(command -v node)"
cat >"$ROOT/nodebin/node" <<NODE
#!/bin/sh
if [ "\$2" = handover ] && [ -n "\$STUB_NODE_FAIL_ONCE" ] && [ ! -e "\$STUB_NODE_FAIL_ONCE" ]; then
  : >"\$STUB_NODE_FAIL_ONCE"; echo "node: simulated failure" >&2; exit 1
fi
exec "$REAL_NODE" "\$@"
NODE
chmod +x "$ROOT/nodebin/node"

# handover_case <write|node> <false|none> <running|stopped>
# Two demos; the first, whose key was <false|none> before, stops while the second runs, and the hand-over
# fails. The first demo's run dir and record must be kept. Then it is retried either while the second
# demo still runs (hand over again) or after the second demo has stopped (restore directly).
handover_case() {
  how="$1"; before="$2"; order="$3"
  echo "== setting: the hand-over fails ($how), key $before before, retry with the other demo $order"
  world; reset_home; mkdir -p "$HOME/.claude"
  if [ "$before" = false ]; then printf '%s' "{\"$KEYNAME\":false,\"model\":\"haiku\"}" >"$SETTINGS"
  else printf '%s' '{"model":"haiku"}' >"$SETTINGS"; fi
  up 9898; D1="$UP_DIR"
  up 9899; D2="$UP_DIR"
  rm -f "$ROOT/node.failed"
  if [ "$how" = write ]; then
    chmod 500 "$D2"
    down "$D1"
    chmod 700 "$D2"
  else
    PATH="$ROOT/nodebin:$PATH" STUB_NODE_FAIL_ONCE="$ROOT/node.failed" down "$D1"
  fi
  check "the first --down failed" test "$DOWN_RC" -ne 0
  check "it says the hand-over failed, and why" grep -q "could not hand $KEYNAME over to the demo in $D2: .*" "$ROOT/down.out"
  check "it says to run --down again" grep -qF -- "--down $D1' again" "$ROOT/down.out"
  check "the first run dir and its record are kept" test -f "$D1/claude-setting.before"
  check "its server is stopped" test ! -e "$TMPDIR/port.9898"
  check "the second demo's server still runs" test -e "$TMPDIR/port.9899"
  check "the key is still true" test "$(key_now)" = true
  check "the second demo's record was not changed" grep -q '"raw":"true"' "$D2/claude-setting.before"
  if [ "$order" = running ]; then
    down "$D1"
    check "the retry succeeded while the other demo runs" test "$DOWN_RC" -eq 0 -a ! -e "$D1"
    check "it handed over: another demo is still running" grep -q "another demo is still running" "$ROOT/down.out"
    check "the key is still true" test "$(key_now)" = true
    down "$D2"
    check "the second demo's stop succeeded" test "$DOWN_RC" -eq 0 -a ! -e "$D2"
  else
    down "$D2"
    check "the second demo stopped: the kept, stopped first run is not counted as running" test "$DOWN_RC" -eq 0 -a ! -e "$D2" -a -z "$(grep 'another demo is still running' "$ROOT/down.out")"
    check "the key is still true until the first demo's retry" test "$(key_now)" = true
    down "$D1"
    check "the retry succeeded although its session and server are gone" test "$DOWN_RC" -eq 0 -a ! -e "$D1"
  fi
  if [ "$before" = false ]; then
    check "the original state is back: key false, other setting unchanged" test "$(key_now)" = false -a "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).model)' "$SETTINGS")" = haiku
  else
    check "the original state is back: no key, other setting unchanged" test "$(key_now)" = no-key -a "$(tr -d ' \n' <"$SETTINGS")" = '{"model":"haiku"}'
  fi
}
for how in write node; do
  for before in false none; do
    for order in running stopped; do
      if [ "$how" = write ] && [ "$(id -u)" = 0 ]; then continue; fi
      handover_case "$how" "$before" "$order"
    done
  done
done

echo "== setting: an older run directory with no record is torn down as before"
world; reset_home; mkdir -p "$HOME/.claude"; printf '%s' "{\"$KEYNAME\":true}" >"$SETTINGS"
up 9898
rm -f "$UP_DIR/claude-setting.before"
down "$UP_DIR"
check "--down succeeded and left the setting alone" test "$DOWN_RC" -eq 0 -a "$(key_now)" = true -a ! -e "$UP_DIR"

echo "== setting: the real HOME was never used"
check "HOME in this test is the fixture" test "$HOME" = "$ROOT/home"

if [ "$FAILS" -eq 0 ]; then echo "RESULT: PASS all"; else echo "RESULT: FAIL $FAILS"; fi
[ "$FAILS" -eq 0 ]
