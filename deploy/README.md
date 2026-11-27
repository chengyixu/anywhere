# Anywhere deployment

Self-host Anywhere as a native Node process under your supervisor (the
provided dedicated Herdr service/shell wrapper or a plain systemd unit).
PostgreSQL 17/pgvector and EmbeddingGemma run in dedicated containers or
equivalent services. Your HTTPS ingress serves the core. The core is
independent of any client machine. Keep the container template for a
separate installation or explicit rollback; do not start the full Compose
stack beside a native core on the same host — they would fight over the
listener and could duplicate workers/intake.

Hosted Pi runs through the Pi SDK inside the core, with persistent per-thread
sessions and ordinary native resources. A separate ordinary Pi CLI runs
interactively in its own Herdr pane. They share configured resources and
authorized core memory, not a live conversation/session or terminal. Both
Discuss and Work fetch core memory. Work defaults to the hosted Pi's normal
read/bash/edit/write tools in its persistent remote working directory; a
native target is optional. Selecting one explicitly uses its enrolled
outbound connector.

## Native layout

Native deployment keeps these paths outside the application release:

| Path or listener | Owner and use |
| --- | --- |
| `/opt/anywhere/current` | Selected release symlink into `/opt/anywhere/releases/<name>`. Anywhere's model is the Magpie group configured by `MAGPIE_MODEL` in the protected environment; group membership is managed in Magpie, not in this repository. |
| `/opt/anywhere/bin/node`, `/opt/anywhere/bin/herdr` | Explicit native runtime binaries. The installer pins/checks the Herdr version and reuses the existing Node binary. |
| `/opt/anywhere/bin/pi` | Ordinary interactive Pi wrapper using the installed pinned Pi runtime under `/opt/anywhere/runtime`. |
| `/opt/anywhere/private/core.env` | Protected raw environment reused by the native launcher; keep credentials out of source and logs. |
| `/opt/anywhere/private/remote-pi-client.json`, `remote-pi-binding.json` | Protected core grant and Magpie URL for the interactive Pi recall extension. |
| `/opt/anywhere/state` | Durable core state, original attachments and hosted Pi sessions under `pi-sessions`. |
| `/opt/anywhere/pi-agent` | Ordinary Pi resource directory used by the hosted SDK runner and interactive CLI. Its provider/settings files contain protected configuration. |
| `/opt/anywhere/models` | Existing pinned embedding/speech model files. |
| `127.0.0.1:4875` | Native core/API and built web UI at `/opt/anywhere/current/web/dist`. |
| `127.0.0.1:5488`, `127.0.0.1:4890` | Dedicated PostgreSQL and Gemma container listeners; preserve their data, model/auth configuration, limits and restart policies. |

`native-core.mjs` reads the raw private environment without shell evaluation,
fixes the native state/resource/web/extractor paths, spawns the selected
compiled server and forwards SIGINT/SIGTERM. It exits with the child's
result. It does not supervise or restart a failed core.

`configure-native-pi.mjs` prepares the dedicated Pi resource directory and
interactive wrapper using the existing Magpie capability. It disables
automatic provider retries and loads `extensions/anywhere.ts` with the
protected core binding. The hosted SDK runner loads `ANYWHERE_PI_AGENT_DIR`
directly and supplies its own scoped context tools/prepared memory; it does
not drive the interactive CLI. Each hosted thread keeps its own working
directory and session. Resource loading follows native Pi settings; shared
resource distribution remains Magpie-owned.

## Native rollout helpers

These scripts mutate the selected production installation and require the
requested production authorization. Review their exact paths, prerequisites
and current release before running them. They are not generic repeatable
setup commands.

- `install-native-runtime.sh`: installs the hash-checked Herdr binary and
  reuses the prior container's Node binary. Requires Linux x86_64 and the
  existing `/opt/anywhere` tree. It does not install the application
  dependencies, media executables, model files or Pi runtime; verify those
  prerequisites separately.
- `configure-native-pi.mjs`: writes protected provider/settings files and
  the Pi wrapper from `private/core.env`, and copies the existing Herdr
  state extension. It requires the installed Pi runtime, existing extension
  and private core client/binding files. Do not use it to change the
  Magpie-selected model/provider/account.
- `activate-native.sh`: targets a dated release and a fresh dated backup
  directory. It requires an inspected dedicated `ANYWHERE_CORE_PANE` in
  Herdr session `anywhere`. It disables/stops only the previous core
  container, captures the database and state/private configuration while
  intake is quiesced, switches `current` and launches the native core in
  that pane. Database and Gemma stay running. The health gate requires
  database, agent, archive and embeddings ready. The error trap restores the
  previous release and container. Existing backup-directory refusal makes
  this a one-time cutover, not a restart command.
- `activate-memory-retrieval.mjs`: fenced release cutover used when a
  release changes retrieval/memory code. It validates exact core
  entrypoints, swaps the release symlink atomically and sends SIGTERM only
  to the inspected core; the dedicated shell starts its replacement.
  Rollback rechecks running work and in-flight sends under a fresh write
  fence. Busy rollback is reported as deferred rather than interrupting
  work. The helper does not restart Herdr, change shared state/schema,
  regenerate credentials, or retry failed runs.
- `check-official-magpie.mjs`: makes bounded read-only model-catalog and
  admin-session requests using protected server credentials and reports safe
  counts/status only. It does not change the archive route or prove
  authenticated admin access, a completed model turn or complete archive
  retention.
- `anywhere-herdr.service`, `anywhere-shell.sh` and `herdr.toml`: dedicated
  service recovery configuration. The root-owned system unit starts only
  `herdr --session anywhere server` from `/opt/anywhere`, depends on Docker
  and orders after network-online. It requests restart after 5 seconds with
  a starts-per-window limit. `HERDR_CONFIG_PATH` selects the dedicated
  config: default shell `/opt/anywhere/current/deploy/anywhere-shell.sh`,
  non-login mode and built-in `resume_agents_on_restore=true`. The shell
  wrapper starts/restarts Node only when Herdr's pane identity matches the
  inspected ID in `/opt/anywhere/state/core-pane`; every other pane remains
  ordinary Bash. `anywhere-shell.sh` must stay executable (git mode 100755,
  guarded by `src/interfaces/deploy.test.ts`).
- `verify-native-recovery.mjs`: **mutating production acceptance**, not a
  health-only check. It sends SIGTERM to the identified core server and
  restarts only `anywhere-herdr.service`, then requires a different core
  PID, ready dependency health and the original interactive Pi session with
  readiness/idle state. Use only for an explicitly authorized recovery
  exercise after inspecting application/native activity. It does not reboot
  the host or test interruption during an in-flight run.
- `backup-native.sh`: release-specific quiesced recovery capture. It
  requires no queued/running application work and a fresh dated backup
  path, stops only the dedicated service, captures database/state/private/Pi
  resources plus application/runtime binaries and Herdr session/service
  configuration, then restarts the service. It restores the dump into a
  separately named database and drops that rehearsal database only after
  success. Existing model files are recorded by checksum; they are not
  embedded in this backup. This script does not schedule backups or perform
  off-host encryption.

Run the committed direct source checks before a requested rollout. Verify the
actual dedicated Herdr pane and all host binaries, private-file permissions
and installed native extraction dependencies before stopping the old core.
Never start a second core to test the same database/state. An uncertain
dispatched run is recovered as unknown rather than automatically repeated.

## Magpie, memory and integrations

Use official unmodified Magpie directly: inference `MAGPIE_API_URL`
(for example `https://your-magpie-host/v1`) and the admin endpoint
`MAGPIE_ADMIN_URL` for transcript access. The supported server-only admin
route is the official same-host loopback API (`http://127.0.0.1:3430`) with
the protected native cookie `magpie_web_3430`, separate from inference bearer
auth; the approved read-only SSH archive transport keeps the admin key on the
Magpie host. Do not add an intermediate gateway or alter Magpie source,
recorder, settings or shared provider ownership.

A reachable catalog/session list does not establish successful chat, capture
freshness or indefinite retention. The recorder is rolling/bounded; retained
Anywhere evidence survives upstream expiry, while uncaptured/expired history
cannot be recovered through enrollment alone. Imported records carry
upstream `cut:true` markers and are bounded snapshots, not complete
conversation history.

Gemma remains the existing authenticated container with its matching
tokenization API and pinned model. Long evidence uses real-tokenizer chunks;
do not change model/index versions as a core launch side effect. Existing
verified speech weights remain in place.

Telegram uses a protected server-only bot credential reference; WeChat QR
confirmation stores encrypted account secrets. Pairing, exact
sender/thread approval and outbound enablement are distinct operations.
Social Work defaults to hosted Pi with no target; a native agent is an
explicit optional destination.

## HTTPS and recovery

`nginx.anywhere.conf` owns the Anywhere origin and loopback upstream;
`nginx.conf.example` is the separate-site template. Preserve bearer headers,
11 MiB uploads and SSE without buffering, and keep `ANYWHERE_ALLOWED_ORIGINS`
exact. Certbot renewal and the scoped `renew-nginx.sh` reload hook reload
nginx only for the dedicated certificate. Inspect the installed Nginx
configuration before an authorized reload. Website hosting can be separate
with an exact allowed origin.

Detached Herdr provides a persistent remote workspace across client
disconnects. Recovery evidence must show a new core PID, ready
database/agent/archive/embeddings and the preserved interactive Pi session
with `interactive_ready`/idle status. These checks verify core-process
recovery and dedicated Herdr restart/resume while idle; they do not verify
in-flight execution replay. Boot enablement can be configured, but reboot
recovery needs its own test.

For backup, retain a consistent PostgreSQL custom-format dump, original
attachments, hosted Pi sessions, interactive Pi sessions/resources and the
channel-encryption key in a protected off-host destination. Preserve the
protected client/binding configuration and enough release/runtime
information to restore native execution. Quiesce Anywhere worker/intake
before capturing database plus private state so metadata and bytes agree.
Restore into an isolated database/state directory, run only committed
migrations, check hashes/grants/unknown-run handling, then explicitly select
the recovered core. Do not overwrite the active authority during a restore
rehearsal.

## Retained container template

`compose.yaml`/`Dockerfile` describe a separate container installation. The
templates require explicit private absolute `ANYWHERE_APP_ENV_FILE` and
`ANYWHERE_DATABASE_ENV_FILE` paths and raw env-file support. The database
file contains only its password. The container core's database URL uses its
selected service address; a native core uses the host loopback database
listener from protected configuration. Never print resolved Compose
configuration because it contains secrets. Parser validation can use
`docker compose -f deploy/compose.yaml config --quiet` after supplying
deliberate nonproduction parser inputs.

For a container installation, inspect the host platform and choose explicit
digest-qualified images. Container web root is `/app/web/dist`; the slim
generic image does not include the native media prerequisites. Keep
resource/log/security limits and private listeners if deliberately using a
container deployment.

The core accepts explicit private `_FILE` credentials for
database/bootstrap/channel/Magpie/Gemma/Telegram configuration. They must be
current-process-user regular files with private permissions, no symlinks,
empty/multiline values or simultaneous direct/file values. Container mounts
must satisfy the core uid 1000 ownership; native files must satisfy the
actual native process owner. First startup bootstrap/migration are explicit.
Removing `ANYWHERE_BOOTSTRAP_TOKEN` from configuration does not revoke its
stored token hash; retire it with explicit token revocation.

## Review commands

After a requested rollout, inspect public TLS/web and private API rejection,
all dependency health states and actual Discuss/targetless Work. Verify both
modes recall authorized core evidence; confirm a real Work file/result
persists and a later thread turn resumes its own session. Verify the
interactive Pi extension's separate grant/binding and prepared recall. A
model catalog or compiled test alone does not establish these outcomes.
Inspect extractor availability/media results, social binding state and
native connector availability separately. Exercise service exit/recovery and
host reboot only within their explicit operational authorization, preserving
uncertain runs and delivery outcomes.

Local review commands, from this repository:

```bash
bash -n deploy/install-native-runtime.sh deploy/activate-native.sh deploy/anywhere-shell.sh deploy/backup-native.sh deploy/renew-nginx.sh
node --check deploy/native-core.mjs
node --check deploy/configure-native-pi.mjs
node --check deploy/check-official-magpie.mjs
node --check deploy/verify-native-recovery.mjs
node --import tsx --test src/contracts/contracts.test.ts src/infrastructure/pi/runner.test.ts
bash scripts/with-test-db.sh node --import tsx --test tests/core-service.test.ts tests/core-store.test.ts
```

These are local source/isolated-database checks. `npm run verify` remains the
complete direct source gate. Record installed service identities,
restart/reboot evidence and actual native acceptance separately; local
checks establish no new production acceptance.
