# ADR-0002: Open WebUI consumes Anywhere runs

Status: deployed with Nexora SSO and explicit native Phone call / I speak → text modes. Public HTTPS QA verified native recording through real ASR/Anywhere and mode-specific speech dispatch/playback using synthetic input. Text, Work, retained memory, cancellation, restart persistence and isolated snapshot restore passed; spoken input uses Open WebUI's native OpenAI STT engine routed through loopback Magpie `volcengine-sauc/seed-asr-2.0-duration` (2026-11-25, release `voice-stt-volcengine-20261125`, live backend `transcribe()` verified across WebM/Opus, WAV, MP4/AAC and silence); spoken replies use the native OpenAI TTS engine pointed at a loopback Volcengine adapter (2026-10-29, headless playback verified); human-audible microphone/output and iOS device acceptance remain separate.

The owner requested Open WebUI for text chat and continuous spoken conversation across iPhone, Mac and the web, with Anywhere memory and task execution. Use the official Open WebUI release and its supported Pipe Function seam. Do not fork its UI or add another inference router.

## Ownership

Open WebUI owns login, saved chat messages, browser/PWA presentation and speech interaction. Anywhere continues to own authenticated memory retrieval, persistent hosted Pi sessions, Discuss/Work execution, durable run state and cancellation. Magpie remains the sole inference provider and configuration authority. A voice transcript follows the same Pipe and Anywhere run path as a typed user turn. Built-in server Whisper handles transcription; browser speech synthesis handles playback. No separate conversational model or paid audio account is required.

The deployment is personal and single owner. Nexora OIDC provides interactive sign-in through authorization code + S256 PKCE. A one-time exact issuer/subject linkage preserves the initial Open WebUI UUID, chats and existing role. Password authentication, signup, role inference and unverified email linking remain disabled; profile claims update only after subject lookup succeeds. A protected server file maps that same Open WebUI UUID to the existing Anywhere owner grant. Other users fail before backend access. The grant never enters browser configuration or Function valves. This personal integration is not a multi-tenant credential broker.

## Stateful integration contract

Use injected Open WebUI user/chat/user-message/assistant-message identities. The assistant-message ID identifies one response attempt. The raw current user message is the Anywhere input; neither the entire displayed history nor Open WebUI-generated system/RAG wrappers are appended to the persistent Pi session. Background title, tag, suggestion and other auxiliary tasks must never launch an Anywhere run.

Durable SQLite mappings retain chat-to-thread and response-to-run identity. Reserve mutation intent before sending it, submit once, and reconcile a known uncertain acceptance through read-only API calls. An interrupted or ambiguous Work outcome never starts a second command automatically. Unsupported edits, branches and regenerations require a new chat rather than pretending to rewind a persistent Pi session.

Anywhere currently publishes durable run snapshots through SSE, not live model token deltas. The Pipe exposes queue/running status and the final retained output. Speech latency therefore includes the full Anywhere turn. Do not advertise realtime audio-model latency or token streaming. Open WebUI Stop must explicitly cancel the independently running Anywhere job; closing an SSE stream alone is insufficient.

## Deployment and recovery

Run a digest-qualified official Linux amd64 image as a separate service with its own persistent data, stable secret key and private owner mapping. Bind only loopback4880 using host networking to reach the existing native Anywhere loopback4875. Nginx owns the dedicated HTTPS origin with SSE buffering disabled and WebSocket upgrades enabled. Existing Anywhere, PostgreSQL, Gemma, Magpie and their credentials are preserved.

The exact source, canonical generated JSON schemas, image digest and effective configuration are release inputs. Runtime dependency installation is disabled. Backups must capture SQLite consistently (online backup API or stopped service), the integration mapping database, remaining data and protected configuration. Rolling back an image alone does not roll back a database migration. Recovery must use an inspected matching snapshot; no recurring backup or host reboot recovery is implied by a one-time test.

## Verification

The direct source gate includes Python Pipe and deployment tests in addition to existing guards, contracts and application tests. The architecture profile includes the new integration sector. Controlled HTTP tests establish protocol/authentication/failure behavior; live acceptance separately establishes actual TLS/login, both Anywhere modes, retained memory, transcription, restart persistence and rollback/restore. Browser support does not establish locked-screen or background iPhone calling.
