#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then
  printf 'Usage: bash integrations/openwebui/voice-ui/verify.sh SOURCE UPSTREAM_TAR_GZ\n' >&2
  exit 2
fi
sector="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repository="$(cd "$sector/../../.." && pwd)"
export OPENWEBUI_SOURCE="$(cd "$1" && pwd)"
export OPENWEBUI_ARCHIVE="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
python3 -I "$sector/patch.py" --source "$OPENWEBUI_SOURCE" --archive "$OPENWEBUI_ARCHIVE" --check
python3 -I "$sector/test_voice_modes.py"
cd "$repository"
"${NODE_BIN:-node}" "$OPENWEBUI_SOURCE/node_modules/vitest/vitest.mjs" run --config "$sector/vitest.config.ts"
