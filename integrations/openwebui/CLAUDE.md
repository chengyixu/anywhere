# Open WebUI integration sector

Owns the single `anywhere_pipe.py` Function source and `test_anywhere_pipe.py` controlled TCP suite. This is a private single-owner adapter, installed through the official Open WebUI Function API. Open WebUI retains its original UI/branding. Magpie and Anywhere retain model/provider ownership.

Read `README.md` for configuration and supported journeys. Validate requests/responses against generated `contracts/schemas.json`; do not copy the server contracts or enforce UUIDs on canonical identifiers. Credentials come only from a current-user regular mode0600 JSON file named by `ANYWHERE_OPENWEBUI_CONFIG`, never valves or client request fields.

Guard every auxiliary task before configuration, disk or network access. Require the injected user mapping, stable chat/assistant/user IDs, raw user turn and owner admin grant. Send only that raw turn. Never replay history or trust body identity/target overrides. Discuss and Work use the same authorized core memory path.

SQLite reservations and nonblocking per-chat flock prevent duplicate thread creation/run submission. Persist before mutation; reconcile uncertain results with GET, never repeat an unknown POST. Reject edits, regeneration and branches before remote effects. Upload only the current message's own owner-checked Open WebUI files, once each, before its run; a failed or unknown upload ends the chat without a run. Preserve cancellation, close SSE, and attempt a bounded remote cancellation for a known/reconciled run. SSE reports durable state and the final answer, not fabricated token deltas. Errors expose fixed codes without upstream error bodies.

Direct verification uses the project venv and real aiohttp loopback servers. `python -m unittest discover -s integrations/openwebui -p 'test_*.py'`. Runtime pins are in `requirements-test.txt`; install only in a project venv. No production account/config writes, CI or dependency installation at Function import.
