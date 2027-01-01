#!/bin/sh
set -eu
if [ "$#" -eq 1 ]; then
  export AGUI_PROTOCOL_FIXTURE_CASE="$1"
fi
mkdir -p /tmp/browser-home /tmp/work
cp -R /suite/. /tmp/work/
ln -s /opt/deps/node_modules /tmp/work/apps/dojo/e2e/node_modules
cd /tmp/work/apps/dojo/e2e
# The harness drives one Chromium worker.
exec timeout --signal=TERM --kill-after=10s 180s node --import /opt/deps/node_modules/tsx/dist/loader.mjs --test fixture-tests/protocol-check.test.ts
