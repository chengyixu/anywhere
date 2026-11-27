# Dedicated Open WebUI deployment

This directory owns one official Open WebUI service. The manifest pins the
standard linux/amd64 image to
`ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1`.
It retains upstream branding and uses the Anywhere Function for both model
choices. Native Anywhere remains untouched on loopback `4875`. Open WebUI
binds loopback `4880` with host networking, exact HTTPS CORS and secure
cookies.

The dedicated base is `/opt/openwebui` mode 0700 with marker
`deployment-owner` (configurable via `OPENWEBUI_DEPLOYMENT_MARKER`).
`private/`, `data/`, `releases/` and `backups/` remain separate. Session key,
local admin login, Anywhere mapping and generated canonical schema live in
`private/`. Never print those files or run Compose config with env
resolution in logs. The image/runtime must contain aiohttp, pydantic and
jsonschema. Runtime pip/frontmatter requirements are disabled. `seed-cache`
fails before startup if those dependencies are missing; an inspected pinned
image layer would then be required, with no runtime installation.

Preparation accepts an existing protected Anywhere admin client JSON. Owner
IDs follow the canonical arbitrary identifier contract, including
`local-owner`. The login identifier defaults to `owner@openwebui.local`; it
is local application configuration and sends no email. The password and
stable session key are generated once and kept mode 0600 outside releases.

Run the following on the authorized host after staging the reviewed source
in a private task directory. Substitute paths to the staged
client/schema/Pipe, your public origin and a fresh release name; do not
paste secret values into arguments:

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

`prepare` checks host identity, free port `4880`, Docker/Compose/nginx,
current Anywhere health, at least 12 GiB disk and 3500 MiB available RAM. Set
`OPENWEBUI_PUBLIC_ORIGIN` to your HTTPS origin and `OPENWEBUI_EXPECTED_IP`
to your host's public address to pin the host identity check. It refuses a
foreign ownership marker, symlinks, changed existing grants/schema or an
implicit current-release switch. Canonical schemas use a separate
regular-file reader bounded to 1 MiB on both initial preparation and rerun;
credential files retain their mode 0600, current-user and 64 KiB limit.
`seed-cache` runs only a network-disabled dependency check container and a
stopped temporary image container. It copies the official image's embedded
cache before mounting persistent data, then checks for base Whisper model
bytes. Existing incomplete cache fails closed. This prevents an empty data
bind from hiding the bundled voice model.

Wait for `/health` on loopback `4880` to return `{"status":true}` and inspect
the dedicated container health. Keep public ingress closed during
first-admin bootstrap:

```sh
python3 -I /opt/openwebui/current/provision.py \
  --pipe-file /opt/openwebui/current/anywhere_pipe.py
python3 -I /opt/openwebui/current/host.py ingress
```

Provisioning uses the official first-admin signup gate, which permits the
first user with signup disabled, then authenticates subsequent runs through
signin. Only the Function with ID `anywhere` and ownership metadata
`anywhere-openwebui` may be created/updated/toggled. Existing foreign
functions are preserved. No Function sync/delete or valve writes occur. It
binds the authenticated admin ID to the owner mapping **in place**,
preserving the container's file-bind inode, saves the admin API session
privately in `private/session.json`, and requires exactly `anywhere.discuss`
and `anywhere.work` in `/api/models`. Unknown mutation outcomes are read
back once without POST replay. Normal reruns inspect desired state first.

Ingress writes only `sites-{available,enabled}/<OPENWEBUI_NGINX_SITE>` and
its dedicated cert renewal hook. It first checks onboarding is over and
signup remains disabled. Certbot uses the existing `/var/www/certbot`
webroot, a separate certificate name and
`--register-unsafely-without-email` when no real email was supplied. The
dedicated certificate renewal hook reloads nginx only for this certificate.
SSE buffering/cache are disabled, Authorization and websocket upgrade
headers are preserved, and timeouts cover the Pipe deadline. All four
response headers (HSTS, nosniff, referrer policy and X-Accel-Buffering)
share the HTTPS server scope with `always`, preserving nginx inheritance in
the proxy location and headers on error responses. Failures restore both
the prior site bytes and prior enabled-link presence.

The declared service limit is 3 GiB RAM, 2 CPUs, 512 PIDs and 3×10 MiB
Docker logs. The process has no Docker socket, native Anywhere/private
Magpie mount, capabilities or privilege escalation. Direct provider/Ollama
connections, realtime audio, voice prompt mutation,
title/tag/follow-up/query/autocomplete generation and persistent UI config
overrides are disabled. Settings changed through the UI do not override the
declared environment after restart. Built-in local base Whisper STT and
browser TTS remain enabled; actual microphone, transcription and playback
require browser acceptance.

## SSO with your identity provider

`sso.py prepare` requires a stopped service, a matching full snapshot, exact
public-client registration evidence, approved discovery and a protected
explicit issuer/subject → existing user UUID binding. It preserves the
official image, chats, role, grant and private session key; local password
authentication/form, OAuth signup and email merging are disabled. Public
PKCE S256 with token authentication `none` is explicit even when discovery
omits `none` from its advertised list. Role/group inference is disabled.
Profile name/email update only after the linked subject matches. Set
`OIDC_ISSUER` to your provider's issuer (for example
`https://identity.example.com/api/auth`); the reference deployment uses
Nexora Identity.

Run the emitted `sso.py link-command` once through the same pinned image
with no network, no migrations and bytecode disabled; it uses official
async Users methods and closes its engines. Preserve the paired snapshot for
rollback. `provision.py --sso --pipe-file ...` validates
`private/session.json` through the existing session endpoint and never falls
back to a password. `private/sso.env` contains the registered public client
ID separately from the stable session key.

## Snapshot and restore

Snapshot and restore are explicit commands, with no timers. The SQLite
helper uses SQLite's online backup API and captures WAL content. A
restorable multi-file snapshot requires the dedicated service stopped so
webui.db, Pipe mappings, uploads and private config describe the same point
in time. Standard Hugging Face links under `data/cache` are materialized as
mode 0600 regular files. Each link hop must remain inside the real cache
root and resolve to a regular file; broken/cyclic links, directory links,
escapes, special files and links elsewhere fail closed. Snapshot checksums
cover the materialized bytes, and restore verifies them before replacing
state. Quiesce active Anywhere runs first; stopping Open WebUI alone does
not prove the core has no independent work. Then:

```sh
docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml stop
python3 -I /opt/openwebui/current/operations.py snapshot /opt/openwebui/backups/<new-snapshot-name>
docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml start
```

To restore, stop the dedicated service, keep the snapshot's original release
directory, and run
`python3 -I /opt/openwebui/current/operations.py restore /opt/openwebui/backups/<snapshot-name>`.
This verifies every file checksum, retains displaced data/private state in a
new protected backup directory, and selects the retained release. Because
restore replaces bind source inodes, restart with
`docker compose -p anywhere-openwebui -f /opt/openwebui/current/compose.yaml up -d --force-recreate --no-build --pull never`,
then inspect health, owner auth, both models and core health. A new
binary/image version is not automatically rolled backward across database
migrations; restore the paired original release and state together.
Preserve an independent copy of protected snapshots according to your backup
policy.

## Releases and checks

Releases are same-content copies of the previous release with a scoped
change (frontend patch, Pipe update, STT/TTS engine selection or SSO
parameters). Rollout artifacts are operational scripts that update the
owned `anywhere` Function through Open WebUI's model layer in the stopped,
network-isolated, pinned image, always with a paired snapshot. The
reproducible five-file Svelte patch and rollout contracts live in
`integrations/openwebui/voice-ui/`. Release checks ignore only standard
CPython bytecode whose adjacent source exists and exclude it from new
releases. Snapshot traversal remains strict. `operations.py`
deterministically closes both SQLite backup connections before manifest
enumeration. Use `python3 -I -B` for administrative Python helpers to keep
generated caches out of releases.

Focused local gates:

```sh
.venv/bin/python -m unittest discover -s integrations/openwebui -p 'test_*.py'
.venv/bin/python -m unittest discover -s deploy/openwebui -p 'test_*.py'
docker-compose -f deploy/openwebui/compose.yaml config --no-env-resolution --no-path-resolution --format json
```

The tests prove real loopback HTTP bootstrap/Function updates, Pipe HTTP/SSE
and persistence guards, private file handling, real-schema preparation
reruns, site rollback, cache-link materialization and paired
SQLite/config snapshot restoration. With local nginx and openssl installed,
an isolated HTTPS test verifies all four headers on 200 and 503 responses;
without those tools it reports an explicit skip and the static inheritance
guard still runs. These tests do not establish live deployment, model
completion, browser disconnect propagation or voice playback; inspect those
on the actual target before claiming acceptance.
