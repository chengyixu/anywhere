#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="${ANYWHERE_OPENWEBUI_PYTHON:-$ROOT/.venv/bin/python}"
if [[ ! -x "$PYTHON" ]]; then
  printf '%s\n' 'Open WebUI contract tests require an installed Python environment with integrations/openwebui/requirements-test.txt. Set ANYWHERE_OPENWEBUI_PYTHON or prepare the documented repository-local .venv; no runtime is downloaded by this gate.' >&2
  exit 1
fi
"$PYTHON" -I -c 'import aiohttp, jsonschema, pydantic; print("Open WebUI HTTP/schema dependencies available")'
"$PYTHON" -I -m unittest discover -s "$ROOT/integrations/openwebui" -p 'test_*.py' -v
"$PYTHON" -I -m unittest discover -s "$ROOT/deploy/openwebui" -p 'test_*.py' -v
"$PYTHON" -I -m unittest discover -s "$ROOT/integrations/openwebui/voice-ui" -p 'test_*.py' -v
if [[ -n "${OPENWEBUI_SOURCE:-}" && -n "${OPENWEBUI_ARCHIVE:-}" ]]; then
  bash "$ROOT/integrations/openwebui/voice-ui/verify.sh" "$OPENWEBUI_SOURCE" "$OPENWEBUI_ARCHIVE"
else
  printf '%s\n' 'Native voice source/build checks are separate: supply OPENWEBUI_SOURCE and OPENWEBUI_ARCHIVE to verify the pinned Svelte patch and behavioral tests.'
fi
