#!/usr/bin/env bash
set -euo pipefail
root=${ANYWHERE_ROOT:-/opt/anywhere}
# Herdr restores this dedicated core pane as a shell; other panes stay ordinary Bash.
if [[ ${HERDR_ENV:-} == 1 && -r "$root/state/core-pane" && ${HERDR_PANE_ID:-} == "$(<"$root/state/core-pane")" ]]; then
  trap 'exit 0' TERM INT
  while true; do
    "$root/bin/node" "$root/current/deploy/native-core.mjs" &
    core_pid=$!
    trap 'kill -TERM "$core_pid" 2>/dev/null || true; wait "$core_pid" || true; exit 0' TERM INT
    wait "$core_pid" || true
    printf 'Anywhere core exited; restarting in five seconds. Interrupted runs require inspection.\n' >&2
    sleep 5
  done
fi
exec /bin/bash "$@"
