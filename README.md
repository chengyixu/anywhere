# Anywhere

Shared project conversation and recall across native agents, web, iOS, Telegram and WeChat, with one cloud core. Hosted Pi uses the configured Magpie provider. Native agents keep their own harness/session/files; Anywhere binds central gateway evidence to projects and threads rather than uploading the same transcript from every machine.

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

- Typed resource registry: projects, threads, devices, products/sources, workspaces, social connections and deployment metadata, with revision checks and project grants.
- Supported Magpie gateway transcript reader and central retained context projection, bounded/truncated provenance, scoped exact fetch, lexical/vector candidate retrieval and rank fusion, consumer catchup/ack.
- Genuine Pi SDK conversation worker with restricted context tools and persistent sessions; durable requests/runs and explicit unconfigured states.
- CLI, MCP stdio server, native Pi session-header/recall extension, and outbound registered Herdr target connector.
- Magpie-inspired responsive web client and native SwiftUI iOS app with Keychain, durable run recovery and editable speech input.
- Telegram grammY and Tencent iLink-derived WeChat direct-text transports, protected account state, sender/thread grants, durable intake/checkpoints/reply intent and explicit unknown delivery outcomes.

The application does not publish or change Magpie's official source, provider selection, shared instructions or MCP ownership. Android is deferred.

## CLI and native agents

```bash
export ANYWHERE_URL=http://127.0.0.1:4875
export ANYWHERE_TOKEN=your-scoped-token
npm run cli -- status --json
npm run cli -- resources list --kind project --json
npm run cli -- context search 'the idea from my phone' --project project-id --json
npm run cli -- context catchup --project project-id --consumer native-session --json
npm run cli -- mcp --project project-id --consumer native-session
```

Use `npm run cli -- help` for exact commands and source binding. Extension/connector setup is in extensions/README.md and docs/setup.md. These instructions do not install shared config into your agents automatically.

## Verify

```bash
npm run verify
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/already-installed/chromium npm run test:browser
DEVELOPER_DIR=/path/to/installed/Xcode.app/Contents/Developer bash ios/scripts/verify.sh
OWLSPACE_MAP_DIR=/path/to/installed/sector_map bash scripts/check-map.sh
```

Verification creates isolated local databases, uses controlled protocol servers and inspects real compiled client/API behavior. No production DB, live bot sends or account pairing occurs in automated tests. Existing model/provider credentials and live account eligibility are separate acceptance boundaries.

## Current operational boundaries

- Magpie's existing recorder is opt-in, rolling and truncated. The reader cannot recover absent/expired content; verify deployed archive settings and long-term retention before claiming complete history.
- Gemma requires a real configured embedding endpoint/model. The approved local activation uses hash-verified EmbeddingGemma Q8_0 and an authenticated loopback endpoint; actual bilingual samples and app semantic recall passed. Broad language quality and production performance still need evaluation.
- Full interactive terminal rendering is not implemented. Native work delegates a prompt to the registered Herdr target. Private file uploads are project-scoped; text/JSON extraction works, while image/PDF/audio analysis remains explicitly unsupported.
- WeChat initially supports direct text. Real account authorization, reply-token lifetime and media capabilities must be tested with the selected account; completed output survives failed social delivery.
- Native iOS builds and contract tests pass; full device/account acceptance needs appropriate local signing and available platform automation. Do not weaken Keychain storage to make unsigned builds appear functional.

See HOW-IT-WORKS.md, CONTEXT.md, docs/adr/0001-architecture.md, docs/social-setup.md and docs/semantic-search.md for ownership and deployment boundaries.
