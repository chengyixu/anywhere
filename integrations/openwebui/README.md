# Anywhere in Open WebUI

Install `anywhere_pipe.py` as the single owned Function `anywhere` using `deploy/openwebui/provision.py`. It exposes `anywhere.discuss` and `anywhere.work`. Both call the existing authenticated Anywhere core, which owns memory retrieval, Magpie routing and hosted Work execution. The Function has no provider credentials, native attachment target or secret valves.

The private configuration is a current-user owned regular mode0600 JSON file; `ANYWHERE_OPENWEBUI_CONFIG` names its absolute path. All keys are required:

```json
{
  "base_url": "http://127.0.0.1:4875",
  "token": "<existing owner admin token>",
  "owner_id": "local-owner",
  "openwebui_user_id": "<provisioned Open WebUI user ID>",
  "schemas_path": "/run/anywhere/schemas.json",
  "data_dir": "/app/backend/data/anywhere",
  "timeout_seconds": 3600
}
```

Cleartext HTTP is allowed only on literal loopback. The adapter checks `/api/me` for the configured owner, and admin=true before any remote mutation. Only the injected Open WebUI user ID is accepted. No body identity can replace it.

Each saved Open WebUI chat maps to one durable Anywhere thread. Each user turn maps to one deterministic request ID and accepted run; input and earlier-history comparisons use the same leading/trailing whitespace normalization. SQLite reservations are written before POST; nonblocking per-chat file locks serialize different Function instances/workers. A lost response causes a bounded GET reconciliation, never another mutation attempt. Run reconciliation requires the core's authenticated `GET /api/runs?threadId=...&requestId=...` filter to apply before its oldest-first 500-row limit. Unresolved operations remain reserved across restarts. A duplicate completed turn returns its stored answer; legacy completed rows with NULL results recover through authenticated GET by run ID or filtered request lookup, never POST. Empty-string answers remain valid cached results. Changed payloads, edits, branches, regeneration and multiple model children require a new chat. New turns must parent the previous terminal assistant message (`completed`, `failed`, or `cancelled`), while unresolved/in-progress turns (`reserved`, `queued`, `running`, `unknown`, or upload-failed) still require a new chat. Temporary/imported history is rejected conservatively.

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

## Attached files

Only the files of the current user message (`user_message.files`, type `file`) are sent; Open WebUI resends earlier chat files on every turn, and the Anywhere thread session already holds what was attached before. Before any network call the Function reads each Open WebUI file record, requires the injected user as its owner, selects a contract media type (declared type, else the filename extension), and bounds the read to 10 MiB. At most eight files are accepted per turn, and the message needs text. Collections, web pages, pasted images, names the contract rejects, and names containing `"`, a control character, a leading BOM or a literal `%22`/`%0A`/`%0D` (which the core's multipart parser would change), and names over the contract length in UTF-16 code units are refused with `ATTACHMENT_UNSUPPORTED`; a failing Open WebUI file lookup reports `ATTACHMENT_UNAVAILABLE`.

The turn is reserved as `uploading` with no run payload. Each file is uploaded once to `POST /api/attachments` in the mapped thread, with a raw UTF-8 multipart filename, and the response must match owner, thread, name, type, size and SHA256. Only then is the run payload, with its `attachmentIds`, stored and submitted. An upload is never repeated: a 4xx reports `ATTACHMENT_REJECTED_NEW_CHAT_REQUIRED`, while any other outcome reports `ATTACHMENT_UNKNOWN_NEW_CHAT_REQUIRED` and no run is created. The upload response echoes the whole extracted text, so its read bound is six times the file bound. Pi then reads the whole file through `attachment_read`; its own context window and compaction bound what it keeps. Open WebUI's own retrieval still runs for these models, but the Function ignores the rewritten prompt. On later turns Open WebUI 0.12.4 prefixes each earlier file-bearing user message with an `<attached_files>` block (a separate leading text part when the file is an image); each turn stores its Open WebUI file IDs, and the history check requires that block to list exactly those IDs before comparing the remaining text with the stored raw input. Edited text, a file removed in place, a forged block or a missing block (for example when Open WebUI adds no file context) all end the chat with `NEW_CHAT_REQUIRED`; turns without files are compared unchanged.
