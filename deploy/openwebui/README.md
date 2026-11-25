# Dedicated Open WebUI deployment

This directory owns one official Open WebUI v0.12.4 service on your server. The manifest pins the standard linux/amd64 image to `ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1`. It retains upstream branding and uses the Anywhere Function for both model choices. Native Anywhere remains untouched on loopback4875. Open WebUI binds loopback4880 with host networking, exact HTTPS CORS and secure cookies.

The dedicated base is `/opt/openwebui` mode0700 with marker `deployment-owner` containing `openwebui-anywhere-20261028`. `private/`, `data/`, `releases/` and `backups/` remain separate. Session key, local admin login, Anywhere mapping and generated canonical schema live in `private/`. Never print those files or run Compose config with env resolution in logs. The image/runtime must contain aiohttp3.14.5, pydantic2.13.4 and jsonschema4.26.0. Runtime pip/frontmatter requirements are disabled. `seed-cache` fails before startup if those dependencies are missing; an inspected pinned image layer would then be required, with no runtime installation.

Preparation accepts an existing protected Anywhere admin client JSON. Owner IDs follow the canonical arbitrary identifier contract, including `local-owner`. The login identifier defaults to `owner@openwebui.local`; it is local application configuration and sends no email. The password and stable session key are generated once and kept mode0600 outside releases.

Run the following on the authorized host after staging the reviewed source in a private task directory. Substitute paths to the staged client/schema/Pipe and a fresh release name; do not paste secret values into arguments:

```sh
python3 -I deploy/openwebui/host.py preflight
python3 -I deploy/openwebui/host.py prepare \
  --release '<release-name>' \
  --client-file '<existing protected admin client JSON>' \
  --owner-id local-owner \
  --schemas-file contracts/schemas.json \
  --pipe-file integrations/openwebui/anywhere_pipe.py
python3 -I /opt/openwebui/current/host.py seed-cache
docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml up -d --no-build --pull never
```

`prepare` checks host identity, free port4880, Docker/Compose/nginx, current Anywhere health, at least12GiB disk and3500MiB available RAM. It refuses a foreign ownership marker, symlinks, changed existing grants/schema or an implicit current-release switch. Canonical schemas use a separate regular-file reader bounded to1MiB on both initial preparation and rerun; credential files retain their mode0600, current-user and64KiB limit. `seed-cache` runs only a network-disabled dependency check container and a stopped temporary image container. It copies the official image's embedded cache before mounting persistent data, then checks for base Whisper model bytes. Existing incomplete cache fails closed. This prevents an empty data bind from hiding the bundled voice model.

Wait for `/health` on loopback4880 to return `{"status":true}` and inspect the dedicated container health. Keep public ingress closed during first-admin bootstrap:

```sh
python3 -I /opt/openwebui/current/provision.py \
  --pipe-file /opt/openwebui/current/anywhere_pipe.py
python3 -I /opt/openwebui/current/host.py ingress
```

Provisioning uses the official first-admin signup gate, which permits the first user with signup disabled, then authenticates subsequent runs through signin. Only the Function with ID `anywhere` and ownership metadata `anywhere-openwebui` may be created/updated/toggled. Existing foreign functions are preserved. No Function sync/delete or valve writes occur. It binds the authenticated admin ID to the owner mapping **in place**, preserving the container's file-bind inode, saves the admin API session privately in `private/session.json`, and requires exactly `anywhere.discuss` and `anywhere.work` in `/api/models`. Unknown mutation outcomes are read back once without POST replay. Normal reruns inspect desired state first.

Ingress writes only `/etc/nginx/sites-{available,enabled}/openwebui-selfhost`. It first checks onboarding is over and signup remains disabled. Certbot uses the existing `/var/www/certbot` webroot, a separate certificate name and `--register-unsafely-without-email` when no real email was supplied. The dedicated certificate renewal hook reloads nginx only for this certificate. SSE buffering/cache are disabled, Authorization and websocket upgrade headers are preserved, and timeouts cover the Pipe deadline. All four response headers (HSTS, nosniff, referrer policy and X-Accel-Buffering) share the HTTPS server scope with `always`, preserving nginx inheritance in the proxy location and headers on error responses. Failures restore both the prior site bytes and prior enabled-link presence.

The declared service limit is3GiB RAM,2CPUs,512PIDs and3×10MiB Docker logs. The process has no Docker socket, native Anywhere/private Magpie mount, capabilities or privilege escalation. Direct provider/Ollama connections, realtime audio, voice prompt mutation, title/tag/follow-up/query/autocomplete generation and persistent UI config overrides are disabled. Settings changed through the UI do not override the declared environment after restart. Built-in local base Whisper STT and browser TTS remain enabled; actual microphone, transcription and playback require browser acceptance.

Snapshot and restore are explicit commands, with no timers. The SQLite helper uses SQLite's online backup API and captures WAL content. A restorable multi-file snapshot requires the dedicated service stopped so webui.db, Pipe mappings, uploads and private config describe the same point in time. Standard Hugging Face links under `data/cache` (such as `snapshots/revision/model.bin` to `../../blobs/hash`) are materialized as mode0600 regular files. Each link hop must remain inside the real cache root and resolve to a regular file; broken/cyclic links, directory links, escapes, special files and links elsewhere fail closed. Snapshot checksums cover the materialized bytes, and restore verifies them before replacing state. Quiesce active Anywhere runs first; stopping Open WebUI alone does not prove the core has no independent work. Then:

```sh
docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml stop
python3 -I /opt/openwebui/current/operations.py snapshot /opt/openwebui/backups/<new-snapshot-name>
docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml start
```

To restore, stop the dedicated service, keep the snapshot's original release directory, and run `python3 -I /opt/openwebui/current/operations.py restore /opt/openwebui/backups/<snapshot-name>`. This verifies every file checksum, retains displaced data/private state in a new protected backup directory, and selects the retained release. Because restore replaces bind source inodes, restart with `docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml up -d --force-recreate --no-build --pull never`, then inspect health, owner auth, both models and core health. A new binary/image version is not automatically rolled backward across database migrations; restore the paired original release and state together. Preserve an independent copy of protected snapshots according to the owner's existing backup policy.

The current deployed release is `voice-stt-volcengine-20261125` (a same-content copy of `composer-enter-20261117` whose Compose switches STT from local base Whisper to Open WebUI's native OpenAI-compatible STT engine pointed at loopback Magpie `http://127.0.0.1:3425/v1`, model `volcengine-sauc/seed-asr-2.0-duration`, authenticated via the model-scoped `openwebui-stt` gateway key in mode0600 `/opt/openwebui/private/stt.env`; `BYPASS_PYDUB_PREPROCESSING` stays false so iOS Safari MP4/AAC recordings continue transcoding cleanly; rollback snapshot `pre-voice-stt-volcengine-20261125`, previous release `composer-enter-20261117`, rolled out by `artifacts/openwebui/stt-rollout.py`). Before it, `composer-enter-20261117` added the composer Enter fix (`RichTextInput.svelte` no longer throws `RangeError: There is no position before the top-level node` when Enter is pressed with Select All or a selected top-level node; same Compose and image; rollback snapshot `pre-composer-enter-20261117`, previous release `voice-mobile-dock-20261103`, rolled out by `artifacts/openwebui/composer-enter-rollout.py`). Open tabs do not need a reload for the STT cutover because frontend hashes did not change. Before it, `voice-mobile-dock-20261103` added the phone listening dock (rollback snapshot `pre-voice-mobile-dock-20261103`). Before that, the release was `voice-tts-volcengine-20261029` (a same-content copy of `voice-modes-lang-20261029` whose Compose selects the server speech engine; rollback snapshot `pre-voice-tts-volcengine-20261029`, rolled out by `artifacts/openwebui/tts-rollout.py`). Its speech comes from `anywhere-openwebui-tts.service` on `127.0.0.1:4881` (`tts_adapter.py`, `LoadCredential` files `volcengine-key` and `tts-adapter-token` under `/opt/openwebui/private/`; Open WebUI receives only the local token through `private/tts.env`). The previous release `voice-modes-lang-20261029` was the language-aware speech voice release ( built from `nexora-sso-20261029`, previous release `voice-modes-20261029`, rollback snapshot `pre-voice-modes-lang-20261029`), retaining all identity settings from `nexora-sso-20261029`. Its native frontend is a checksum-verified read-only `/app/build` bind; the exact pinned official backend image and original Pyodide assets remain unchanged. The reproducible five-file Svelte patch and rollout contracts live in `integrations/openwebui/voice-ui/`. Both voice modes use the original ASR/TTS/chat path. Public HTTPS tests verified two real transcriptions/completions, no speech in text mode and native utterance start/end in Phone call. The retained stopped snapshots are `pre-voice-modes-resume-20261029` and `pre-voice-modes-lang-20261029`.

The SSO foundation release is `nexora-sso-20261029`. It derives from this initial manifest through `sso.py` and uses Nexora as its sole interactive identity provider. `sso.py prepare` requires a stopped service, a matching full snapshot, exact public-client registration evidence, approved discovery and a protected explicit issuer/subject → existing user UUID binding. It preserves the official image, chats, role, grant and private session key; local password authentication/form, OAuth signup and email merging are disabled. Public PKCE S256 with token authentication `none` is explicit even though Nexora discovery currently omits `none` from its advertised list. Role/group inference is disabled. Profile name/email update only after the linked subject matches.

Run the emitted `sso.py link-command` once through the same pinned image with no network, no migrations and bytecode disabled; it uses official async Users methods and closes its engines. Preserve the paired snapshot for rollback. `provision.py --sso --pipe-file /opt/openwebui/current/anywhere_pipe.py` validates `private/session.json` through the existing session endpoint and never falls back to a password. Account login now uses **Continue with Nexora**; old bootstrap files are historical rollback inputs only. `private/sso.env` contains the registered public client ID separately from the stable session key. The real callback, preserved UUID/chats/role, local signout/relogin, disabled password endpoint and post-SSO Anywhere reply were verified. See `docs/openwebui.md` for access and limits.

Release checks ignore only standard CPython bytecode whose adjacent source exists and exclude it from new releases. Snapshot traversal remains strict. `operations.py` deterministically closes both SQLite backup connections before manifest enumeration; a regression pins success/failure cleanup. Use `python3 -I -B` for administrative Python helpers to keep generated caches out of releases.

Focused local gates:

```sh
.venv/bin/python -m unittest discover -s integrations/openwebui -p 'test_*.py'
.venv/bin/python -m unittest discover -s deploy/openwebui -p 'test_*.py'
docker-compose -f deploy/openwebui/compose.yaml config --no-env-resolution --no-path-resolution --format json
```

The tests prove real loopback HTTP bootstrap/Function updates, Pipe HTTP/SSE and persistence guards, private file handling, real-schema preparation reruns, site rollback, cache-link materialization and paired SQLite/config snapshot restoration. With local nginx and openssl installed, an isolated HTTPS test verifies all four headers on200 and503 responses; without those tools it reports an explicit skip and the static inheritance guard still runs. These tests do not establish live deployment, model completion, browser disconnect propagation or voice playback; inspect those on the actual target before claiming acceptance.
