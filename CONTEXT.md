# Anywhere context

## Intent

A Mac or VM owns its native agent session and files. Magpie owns conversational inference and centrally retained request evidence. Anywhere binds that evidence to authorized projects/threads and exposes recall through web, Swift iOS, CLI/MCP and Telegram/WeChat. Hosted Pi provides cloud conversation independently of whether a native machine is online. Runtime work targets a selected enrolled source; memory sharing does not migrate process state.

## Source and environment

Node 24, PostgreSQL 17 with pg_trgm and pgvector, Pi 1.1.0. `contracts/` is generated from `src/contracts/`. Native Swift models derive from that schema. Database schema defaults to `anywhere` with dedicated database/role recommended; tests create isolated schemas/databases. No production credentials or service assumptions are stored here.

## Configuration owners

- Anywhere core URL, bearer grants, resources and source/session bindings: this service.
- Model/provider names, credentials and shared MCP/skills: Magpie; consume explicit runtime configuration.
- Telegram bot credential and Weixin QR-derived account secret: protected server references and encrypted channel state, never browser configuration values.
- Native Herdr target whitelist and executable: the enrolled machine owner, never arbitrary server shell text.
- iOS bearer token: Keychain; HTTPS origin outside local development.

## Durable boundaries

Magpie's existing normalized recorder is opt-in and bounded. Its admin transcript API supplies a rolling snapshot, not exact native message timestamps or lossless history. The adapter labels provenance/truncation and retains evidence once centrally; it does not guarantee missing capture. Long-term complete archival requires the chosen deployment's verified central archive contract. No per-machine transcript uploader is required.

Runs have stable request IDs and persist before execution. A process interruption after dispatch becomes unknown, not an automatic repeat. Social input IDs deduplicate before Pi; outgoing acceptance is not recipient read status. Runtime, archive, index and account health are separate states.

## Verification

`npm run verify` executes source guards, contract generation, typecheck, real unit tests, isolated PostgreSQL integration tests, builds and native core tests. Browser and generic installed iOS Simulator builds are explicit commands. `scripts/check-map.sh` validates the installed OwlSpace Map engine, with a configurable path. Read test outputs; no remote status substitute.

## Deployment boundary

The product runs locally. Docker/Compose files are deployment templates, not proof of a deployed service. After explicit approval, read-only production inspection confirmed enabled Magpie conversation recording and disabled S3 archival on v0.1.1162. The SSH archive adapter calls the official loopback admin API and keeps its native key remote; production settings remain unchanged. Live hosted Pi, scoped cloud recall and authenticated local Gemma passed sample acceptance. Deployment, live bot/Weixin login and signed iOS distribution require their actual environment/account steps; these are not implied by local verification.
