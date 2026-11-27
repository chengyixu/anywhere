# Open WebUI deployment sector

Owns only the dedicated `/opt/openwebui` deployment, its Compose manifest,
first-admin/Function provisioning, snapshots and separate nginx site. The
native Anywhere core remains on loopback `4875`; Open WebUI uses host
networking with HOST=127.0.0.1 and PORT=4880. Preserve all unrelated
services, ingress, ports and credentials.

`compose.yaml` is JSON-form YAML with one official digest-pinned amd64
service. Environment declarations are authoritative
(`ENABLE_PERSISTENT_CONFIG=false`), auth is required,
signup/direct providers/auxiliary generation/runtime pip installation are
disabled. Exact HTTPS CORS and secure cookies remain enabled. The repo
`compose.yaml` keeps local base Whisper STT and browser TTS; a release can
select the native OpenAI STT engine pointed at loopback Magpie
(`http://127.0.0.1:3425/v1`, model `volcengine-sauc/seed-asr-2.0-duration`,
scoped `openwebui-stt` gateway key in mode 0600 `private/stt.env`, retaining
pydub preprocessing so iOS Safari MP4/AAC recordings keep working) and the
native OpenAI TTS engine pointed at the loopback `tts_adapter.py` (systemd
credentials only, fixed error codes, never a key in compose or env_file
except the local adapter token in `private/tts.env`). `host.py seed-cache`
verifies pinned runtime dependencies and copies the official embedded cache
before data mounting; never hide that cache under an empty bind mount and
claim speech works.

`host.py prepare` requires the task-owned base marker and an existing mode
0600 Anywhere client. Keep session key, admin JSON, owner mapping and schema
outside immutable release directories. Owner IDs accept `local-owner`.
Bootstrap the private first admin before ingress. `provision.py` uses only
official signup/signin and the owned `anywhere` Function
create/update/toggle routes, then verifies exactly Discuss/Work. Never use
Function sync/delete or secret valves. Mapping updates retain the
bind-mounted inode. Session credentials stay in mode 0600
`private/session.json`. Deployed sign-in uses your OIDC provider (the
reference deployment uses Nexora) with
`OAUTH_AUTHORIZE_PARAMS={"prompt":"select_account"}` and explicit subject
linkage to the original UUID; no unverified email merge or password copying.
`sso.py` prepares immutable same-image releases and links through official
Users methods only while stopped with a paired snapshot. Password
authentication stays disabled. After SSO use `provision.py --sso` with the
retained owner JWT; never fall back to signup/password authentication.
Snapshot connections must close before traversal. Release checks accept only
standard generated CPython bytecode with adjacent source; snapshots remain
strict.

Ingress touches only
`sites-{available,enabled}/<OPENWEBUI_NGINX_SITE>` and its dedicated cert
renewal hook. Preserve prior file and enabled-link state on rollback. No
global nginx rewrite. Snapshot SQLite through its online backup API; require
a stopped service to make both databases, mapping/config and files one
restorable point in time. Restore only while stopped and retain displaced
state. Never add a timer automatically.

Focused tests:
`python -m unittest discover -s deploy/openwebui -p 'test_*.py'`. Parse
Compose without secrets using
`docker-compose -f deploy/openwebui/compose.yaml config --no-env-resolution --no-path-resolution --format json`.
Tests are local; only the explicitly authorized rollout may run
host/provision/operations against production. No CI or git mutations here.
