#!/usr/bin/env bash
set -euo pipefail
: "${GEMMA_MODEL_FILE:?set the verified local EmbeddingGemma GGUF path}"
: "${GEMMA_MODEL:?set the exact model/revision marker used by Anywhere}"
if [[ ! -f "$GEMMA_MODEL_FILE" ]]; then printf '%s\n' 'Configured Gemma model file is missing.' >&2; exit 1; fi
RUNNER="${LLAMA_SERVER_BIN:-llama-server}"
# No implicit model download and no conversational provider change.
exec "$RUNNER" --model "$GEMMA_MODEL_FILE" --alias "$GEMMA_MODEL" --embedding --pooling mean --embd-normalize 2 --host 127.0.0.1 --port "${GEMMA_PORT:-4890}" --ctx-size 2048
