# Deployment sector

Owns the native launch/configuration helpers, container templates and HTTPS
ingress for a self-hosted Anywhere installation. The core/web runs as a native
Node process under your supervisor — the provided dedicated Herdr
service/shell wrapper or a plain systemd unit. PostgreSQL and Gemma stay in
their dedicated containers or equivalent services. Do not start the full
Compose stack beside a native core on the same host, and do not replace the
database/embeddings containers as part of a core release.

Hosted Pi is the core's persistent Pi SDK runner. The ordinary interactive Pi
CLI has its own Herdr pane/session and uses the same configured native
resource directory; it is a separate session, not the hosted worker's
terminal. Both Discuss and Work fetch authorized core memory; Work defaults
to hosted Pi's normal tools without a native target. Explicit enrolled
targets use the separate outbound connector path. Persist state, Pi resources
and protected credentials outside release directories. Magpie alone owns
provider/model configuration; inference uses its official HTTPS endpoint
directly, and archive access preserves the approved same-host loopback admin
API/cookie or the read-only SSH transport. Do not add a gateway or change
Magpie credentials/configuration.

Source verification is direct; actual target inspection and rollout need
permitted production access. Never execute installation, provider-file
generation, activation or rollback merely to review these helpers. Activation
is a one-time, release-specific cutover with a pre-inspected dedicated pane,
quiesced backup and error rollback. The native launcher forwards signals and
propagates process exit. `anywhere-herdr.service` defines a dedicated named
server restart; `anywhere-shell.sh` restarts Node only in the inspected pane
identified by `/opt/anywhere/state/core-pane`, leaving other panes ordinary
Bash. `herdr.toml` supplies the dedicated default shell and built-in agent
resume through the service's private `HERDR_CONFIG_PATH`.
`verify-native-recovery.mjs` performs those production mutations; do not run
it as a read-only health check.

Keep private raw env files separate; do not print resolved secret
configuration. Database and embedding listeners stay private; the core binds
loopback `4875`. The native web path is `/opt/anywhere/current/web/dist`;
`/app/web/dist` belongs to the container template. Preserve bearer auth, SSE
headers/timeouts and protected attachment/model paths. Container images
remain digest-qualified with an inspected platform. No Magpie private
data/network/Docker socket mounts, recorder changes, retired services or
guessed cloud identities. Parser tests are `src/interfaces/deploy.test.ts`;
parser/source checks, prior container acceptance and native runtime
acceptance are distinct evidence.
