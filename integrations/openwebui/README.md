# Anywhere in Open WebUI

Install `anywhere_pipe.py` as the single owned Function `anywhere` using `deploy/openwebui/provision.py`. It exposes `anywhere.discuss` and `anywhere.work`. Both call the existing authenticated Anywhere core, which owns memory retrieval, Magpie routing and hosted Work execution. The Function has no provider credentials, native attachment target or secret valves.

The private configuration is a current-user owned regular mode0600 JSON file; `ANYWHERE_OPENWEBUI_CONFIG` names its absolute path. All keys are required:

```json
{
  "base_url": "http://127.0.0.1:4875",
  "token": "<existing owner admin token>",
  "owner_id": "local-owner",
  "openwebui_user_id": "<provisioned Open WebUI user ID>",
  "project_id": "<existing Anywhere project ID>",
  "schemas_path": "/run/anywhere/schemas.json",
  "data_dir": "/app/backend/data/anywhere",
  "timeout_seconds": 3600
}
```

Cleartext HTTP is allowed only on literal loopback. The adapter checks `/api/me` for the configured owner, admin=true and empty projectIds, then checks the configured project before any remote mutation. Only the injected Open WebUI user ID is accepted. No body identity can replace it.

Each saved Open WebUI chat maps to one durable Anywhere thread. Each user turn maps to one deterministic request ID and accepted run; input and earlier-history comparisons use the same leading/trailing whitespace normalization. SQLite reservations are written before POST; nonblocking per-chat file locks serialize different Function instances/workers. A lost response causes a bounded GET reconciliation, never another mutation attempt. Run reconciliation requires the core's authenticated `GET /api/runs?threadId=...&requestId=...` filter to apply before its oldest-first 500-row limit. Unresolved operations remain reserved across restarts. A duplicate completed turn returns its stored answer; legacy completed rows with NULL results recover through authenticated GET by run ID or filtered request lookup, never POST. Empty-string answers remain valid cached results. Changed payloads, edits, branches, regeneration, multiple model children and attachments require a new chat. New turns must parent the previous completed assistant message. Temporary/imported history is rejected conservatively.

The current v0.12.4 server injects chat ID, assistant message ID, user message ID and the raw user message. The Pipe uses the raw text because normal `body.messages` may already contain RAG changes. Earlier history is never sent to Anywhere. Auxiliary tasks return immediately, before credentials, state or HTTP. Title, tag and follow-up generation are also disabled at deployment.

The existing Anywhere API streams durable state, not model token deltas. Open WebUI receives status events and the final stored output. Failed/cancelled/unknown runs, invalid schemas, stream errors and premature EOF return explicit fixed codes. The overall deadline includes admission and streaming. Cancellation and deadline expiry close the SSE connection and attempt one bounded remote cancellation, reconciling an uncertain run POST first. All observed run state is saved with its completed output atomically, including when completion wins the cancellation race; the current call still propagates cancellation or reports its deadline. A failed cancel leaves the durable reservation for inspection.

Local verification (Python3.12 project venv, no global package changes):

```sh
uv venv --python 3.12 --no-python-downloads .venv
uv pip install --python .venv/bin/python -r integrations/openwebui/requirements-test.txt
.venv/bin/python -m unittest discover -s integrations/openwebui -p 'test_*.py'
.venv/bin/python -m unittest discover -s deploy/openwebui -p 'test_*.py'
```

The suites exercise real TCP HTTP/SSE, SQLite persistence, concurrency, unknown mutation outcomes, permissions, raw turn selection, branch guards and cancellation. Target container dependency/cache inspection and real browser/voice acceptance remain separate rollout checks; controlled servers do not establish live model or microphone behavior.
