# Anywhere

Shared conversation and recall across native agents, web, iOS, Telegram and WeChat, with one cloud core. The deployed core/web is https://anywhere.example.com on the selected your server server; it runs independently of the Mac. Hosted Pi uses the configured Magpie provider. Native agents keep their own harness/session/files; Anywhere ingests every central gateway session into its own thread rather than uploading the same transcript from every machine. Read [how Anywhere shares context across every agent through Magpie](docs/magpie-context-sharing.md).

## Open WebUI

The deployed Open WebUI client is https://openwebui.example.com, with **Anywhere / Discuss** and **Anywhere / Work** connected to this core. Text, hosted execution, retained cross-chat memory, cancellation, restart persistence and isolated backup restore passed. Bundled Whisper transcription passed; full microphone/call playback remains a separate browser acceptance boundary. See [access and verification](docs/openwebui.md) and [deployment operations](deploy/openwebui/README.md). The client remains the official Open WebUI PWA for iOS, Mac and web.

## Run locally

Requires Node 24, PostgreSQL 17 with pg_trgm/pgvector, and explicit credentials for integrations you enable. Native iOS requires installed Xcode/SDKs; no runtime download is performed.

```bash
npm ci --ignore-scripts
npm run build
cp .env.example .env
chmod 600 .env
# Edit protected values; see docs/setup.md.
node --env-file=.env dist/interfaces/server.js
```

The default core listens on http://127.0.0.1:4875 and serves web/dist. Configure ANYWHERE_WEB_ROOT explicitly when serving a different built location. Website hosting may be separate from the core with an exact origin allowlist.

Set ANYWHERE_MIGRATE=1 on first database startup. Set a random ANYWHERE_BOOTSTRAP_TOKEN with ANYWHERE_OWNER_ID for explicit one-time bootstrap, then remove bootstrap token from startup configuration. Connect the web/iOS client with that initial token and issue narrower source/device tokens for normal use. No credentials are embedded in clients.

## Implemented

- Typed resource registry: threads, devices, products/sources, workspaces, social connections and deployment metadata, with revision checks. All memory belongs to the owner; there are no projects. Memory retrieval is owner-routed through core and Magpie's native context sessions.
- Supported Magpie gateway transcript reader and central retained context projection, bounded/truncated provenance, scoped exact fetch, lexical/vector candidate retrieval and rank fusion, consumer catchup/ack.
- Ordinary remote Pi sessions through Magpie: Discuss answers from fetched core memory; Work uses Pi's normal read/bash/edit/write tools with that memory and needs no native target. Persistent sessions load the configured native Pi resources.
- CLI, MCP stdio server, native Pi session-header/recall extension with bounded prompt-time catchup, and outbound registered Herdr target connector.
- Magpie-inspired responsive web and native SwiftUI iOS with Keychain, durable recovery, editable dictation, authenticated file history/downloads, social connection/QR management and scoped access-token controls.
- Telegram grammY and Tencent iLink-derived WeChat direct-text transports, protected account state, sender/thread grants, durable intake/checkpoints/reply intent and explicit unknown delivery outcomes.

The application does not publish or change Magpie's official source, provider selection, shared instructions or MCP ownership. Android is deferred.

## CLI and native agents

```bash
export ANYWHERE_URL=http://127.0.0.1:4875
export ANYWHERE_TOKEN=your-scoped-token
npm run cli -- status --json
npm run cli -- resources list --kind thread --json
npm run cli -- context search 'the idea from my phone' --json
npm run cli -- context catchup --consumer native-session --json
npm run cli -- mcp --consumer native-session
```

Use `npm run cli -- help` for exact commands and source binding. Extension/connector setup is in extensions/README.md and docs/setup.md. These instructions do not install shared config into your agents automatically.

## Verify

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/already-installed/chromium npm run verify
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/already-installed/chromium npm run test:browser -- --workers=2
DEVELOPER_DIR=/path/to/installed/Xcode.app/Contents/Developer bash ios/scripts/verify.sh
OWLSPACE_MAP_DIR=/path/to/installed/sector_map bash scripts/check-map.sh
```

Verification creates isolated local databases, uses controlled protocol servers and inspects real compiled client/API behavior. No production DB, live bot sends or account pairing occurs in automated tests. Existing model/provider credentials and live account eligibility are separate acceptance boundaries.

## Current operational boundaries

- Magpie's existing recorder is opt-in, rolling and truncated. The reader cannot recover absent/expired content; verify deployed archive settings and long-term retention before claiming complete history. The deployed your server core now imports through the official Magpie transcript API and retains searchable evidence locally in its dedicated database. Cloud chat-to-archive-to-semantic recall passed; the earlier local archive-disable record is historical.
- Gemma requires real embeddings and same-origin tokenization for the configured model. Hash-verified EmbeddingGemma Q8_0, actual bilingual samples and semantic recall passed. Long records use independent complete-source chunks sized by the real tokenizer and physical512-token runner limit, with versioned metadata, per-record failure backoff and scoped coverage/rebuild endpoints. Broad quality and cloud performance still need evaluation.
- Native work delegates a prompt with scoped bounded attachment evidence. A separate live Herdr terminal now provides ANSI observation and explicit keyboard control through authenticated outbound connectors, xterm web rendering and native SwiftTerm. Actual cloud observe/control/release passed on a disposable session; real machine targets still need explicit enrollment and a running connector. See docs/terminal.md.
- Private files retain originals and history/download cards. Strict text/JSON, configured embedded PDF text and English/Chinese screenshot OCR work. Short audio uses a bounded local transcription adapter. A complete SHA256-verified copy of the existing multilingual Whisper small model passed actual English speech extraction on both Mac and cloud; the original incomplete Mac file remains untouched. Cloud PDF extraction and bilingual screenshot OCR also passed over HTTPS. Scanned PDFs and image description remain outside the accepted extraction scope.
- Telegram has encrypted private credential setup and authorized retained-file/media extraction; WeChat has a private scannable QR/verification flow and direct text/provider voice transcripts. Real account authorization still requires the account holder. Sender/thread approval and outbound enablement remain separate. WeChat encrypted original downloads are unavailable and labeled omitted; completed output survives failed delivery.
- Native iOS now includes a native SwiftTerm ANSI terminal and encrypted Telegram/QR pairing controls. The signed installed-SDK build and69 core/contract tests pass. The installed simulator service cannot discover the existing device for UI automation; full device/account acceptance remains blocked. No runtime downloaded or device reset. OwlSpace-specific integration is deferred at the user's request.

See HOW-IT-WORKS.md, CONTEXT.md, docs/adr/0001-architecture.md, docs/social-setup.md and docs/semantic-search.md for ownership and deployment boundaries.
