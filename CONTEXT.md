# Anywhere context

## Intent

A Mac or VM owns its native agent session and files. Magpie owns conversational inference and centrally retained request evidence. Anywhere ingests every Magpie gateway session of the owner into a thread of its own (there are no projects) and exposes owner-wide recall through web, Swift iOS, CLI/MCP and Telegram/WeChat. Remote Pi provides Discuss and Work independently of whether a native machine is online. Both modes fetch core memory. Work executes normal Pi tools on the server; an enrolled native target is optional. Memory sharing does not migrate process state.

## Source and environment

Node 24, PostgreSQL 17 with pg_trgm and pgvector, Pi 1.1.0. `contracts/` is generated from `src/contracts/`. Native Swift models derive from that schema. Database schema defaults to `anywhere` with dedicated database/role recommended; tests create isolated schemas/databases. No production credentials or service assumptions are stored here.

## Configuration owners

- Anywhere core URL, bearer grants, resources and source/session bindings: this service.
- Model/provider names, credentials and shared MCP/skills: Magpie; consume explicit runtime configuration.
- Telegram bot credential and Weixin QR-derived account secret: protected server references and encrypted channel state, never browser configuration values.
- Native Herdr target whitelist and executable: the enrolled machine owner, never arbitrary server shell text.
- iOS bearer token: Keychain; HTTPS origin outside local development.

## Open WebUI integration

The supported Pipe consumes this core's authenticated run API and exposes Discuss/Work; it does not call Pi or Magpie directly. One explicitly mapped Open WebUI account uses protected server configuration, with public signup disabled. Canonical JSON schemas remain generated here. Open WebUI owns its chat presentation and speech services; Anywhere owns memory, execution, sessions and cancellation. Standard voice uses server Whisper transcription and browser speech synthesis; the deployable frontend patch adds an explicit Phone call / I speak → text switch, and server STT/TTS can point at loopback adapters behind your own Magpie. Durable run snapshots provide status and final output; model-token streaming is not currently exposed by the core. See `docs/adr/0002-openwebui.md` and `deploy/openwebui/README.md` for contracts and verification status.

## Durable boundaries

Magpie's existing normalized recorder is opt-in and bounded. Its admin transcript API supplies a rolling snapshot, not exact native message timestamps or lossless history. The adapter labels provenance/truncation and retains evidence once centrally; it does not guarantee missing capture. Long-term complete archival requires the chosen deployment's verified central archive contract. No per-machine transcript uploader is required.

Runs have stable request IDs and persist before execution. A process interruption after dispatch becomes unknown, not an automatic repeat. Social input IDs deduplicate before Pi; outgoing acceptance is not recipient read status. Runtime, archive, index and account health are separate states.

Session ingestion is automatic and owner-wide: about every five seconds the application reads the official Magpie inventory for the single configured owner, binds every gateway session to a thread (`magpie-<fingerprint>`) and re-reads a session's retained text only when its `updatedAt`/size signature changes (at most 20 per tick). An unavailable inventory or ambiguous owner is reported, not guessed. Nothing is adopted by hand, no directory or workspace mapping is needed, and the connector no longer discovers sessions. Centrally absent or expired evidence remains unavailable. Hosted prepared memory reserves space for distinct recent items and ranked centers; memory tools expose availability notices, recent retention order and bounded original pages. Public SDK context projection avoids resending old prepared packets or repeated tool bodies while full evidence remains in the persistent audit history.

Prompt-time native Pi catchup offers bounded evidence without advancing the consumer cursor. Uploaded files retain originals and can carry UTF8, PDF text, OCR or short-audio transcript provenance; native dispatch receives the same bounded source material. Long context indexes use actual tokenizer-sized independent chunks and additive migration002, source fingerprints and scoped progress/backoff. One service indexing operation prevents worker/maintenance overlap.

## Verification

`npm run verify` executes source guards, contract generation, typecheck, real unit tests, isolated PostgreSQL integration tests, builds and native core tests. Browser and generic installed iOS Simulator builds are explicit commands. `scripts/check-map.sh` validates the installed OwlSpace Map engine, with a configurable path. Read test outputs; no remote status substitute.

## Deployment boundary

Deploy the core as a native Node process (a dedicated Herdr session, systemd unit or your own supervisor), exposed through your HTTPS ingress. Core `4875`, the PostgreSQL container and the Gemma embeddings container listen on loopback. Keep protected configuration, models, core state and Pi resources outside release directories, selected by a `current` symlink or equivalent. Do not start the full Compose stack alongside a native core on the same host.

Hosted Pi is the core's Pi1.1.0 SDK runner, with persistent per-thread working directories/sessions under `/opt/anywhere/state/pi-sessions` and native resources from `/opt/anywhere/pi-agent`. Ordinary interactive Pi runs separately through `/opt/anywhere/bin/pi` in its own Herdr pane/session, using that resource directory and the protected Anywhere recall extension/binding. Sharing memory/resources does not merge hosted and interactive sessions or make the CLI the hosted worker. Both Discuss and Work fetch authorized core memory and expose scoped recall; Work defaults to hosted Pi's normal tools without a native target. An explicit native target uses its own enrolled connector/session. Social execution uses the same semantics.

Magpie stays official and unmodified. Point `MAGPIE_API_URL` at your inference endpoint (for example `https://your-magpie-host/v1`) and the archive/history readers at your admin endpoint. The supported transcript access keeps the admin credential on the Magpie host (loopback `http://127.0.0.1:3430` with a protected cookie, or the approved read-only SSH transport) and never adds an intermediate gateway. Endpoint access, completed turns, retained archive coverage and semantic freshness need their own deployment evidence; the native launcher adds no gateway.

Deployment evidence: hosted Pi through the Magpie HTTPS endpoint, central archive replay, semantic recall, SSE/auth, real PDF/OCR/audio extraction and isolated backup restore were verified in a live Linux rollout, as were core recreation and separate database/embeddings restarts. A dedicated `anywhere-herdr.service` unit starts only session `anywhere`, uses protected configuration, restarts after 5 seconds and selects the source-controlled shell wrapper plus built-in agent resume. `/opt/anywhere/state/core-pane` pins the sole pane whose shell restarts the native Node child; other panes stay ordinary Bash. `verify-native-recovery.mjs` acceptance passed deliberate core SIGTERM and service restart with no pending/running run and Pi finished: each produced a new core PID, ready dependencies and the same interactive Pi session file. This verifies process/service recovery while idle, not in-flight execution replay. No host reboot test was performed; reboot recovery remains unverified despite configured boot enablement. Backups include the database, state/private/Pi resources, configuration and runtime binaries; isolated database restore and encrypted off-host decrypt/hash verification passed. Model bytes/OS packages are not embedded and no recurring backup or bare-metal recovery is claimed. See deploy/README.md for helpers and paths.

Terminal/social acceptance verified isolated Herdr observation/control/release, private Telegram credential/WeChat QR controls and scoped Telegram media extraction. WeChat pairing, exact direct sender grant and polling are verified. Native work requires an explicitly selected enrolled target and live connector; hosted Work needs neither. Telegram account acceptance and native iOS full device/UI/distribution acceptance remain incomplete. Source/protocol tests and compiled native builds do not replace account/device/runtime acceptance.
