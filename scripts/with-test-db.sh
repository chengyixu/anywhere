#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ -n "${ANYWHERE_TEST_DATABASE_URL:-}" ]]; then
  exec "$@"
fi
PG_BIN="${ANYWHERE_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
if [[ ! -x "$PG_BIN/initdb" ]]; then
  printf '%s\n' 'Set ANYWHERE_TEST_DATABASE_URL to an isolated localhost test database, or ANYWHERE_PG_BIN to PostgreSQL binaries.' >&2
  exit 1
fi
TASK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/anywhere-test-db.XXXXXX")"
PORT="$(node -e 'const n=require("node:net").createServer();n.listen(0,"127.0.0.1",()=>{console.log(n.address().port);n.close()})')"
cleanup() { "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$TASK_DIR"; }
trap cleanup EXIT INT TERM
"$PG_BIN/initdb" -D "$TASK_DIR/data" --auth=trust --no-locale --encoding=UTF8 >"$TASK_DIR/init.log"
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -l "$TASK_DIR/server.log" -o "-h 127.0.0.1 -p $PORT -k $TASK_DIR" start >/dev/null
"$PG_BIN/createdb" -h 127.0.0.1 -p "$PORT" anywhere_test
export ANYWHERE_TEST_DATABASE_URL="postgresql://$(id -un)@127.0.0.1:$PORT/anywhere_test"
"$@"
