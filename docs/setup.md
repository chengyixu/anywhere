# Local setup and enrollment

## Core

Install the pinned dependency graph with `npm ci --ignore-scripts`. Pi's 1.1.0 family is pinned together through overrides because a mixed 1.1/1.2 graph breaks its public root SDK import. Build with `npm run build`.

Create a dedicated PostgreSQL17 database with pg_trgm/pgvector available. `ANYWHERE_MIGRATE=1` explicitly applies the initial schema. Set `ANYWHERE_DATABASE_URL` to that database. Development tests use `scripts/with-test-db.sh` to create a throwaway local cluster, never the production database.

Copy `.env.example` to a mode0600 local file. Replace owner/bootstrap values; use `openssl rand -base64 36` to generate a one-time bearer secret, and keep it out of logs. Start with `node --env-file=.env dist/interfaces/server.js`. After first bootstrap, remove `ANYWHERE_BOOTSTRAP_TOKEN` from the file; do not rotate/recreate credentials implicitly on startup. Core serves the built web UI on loopback port4875 by default.

Set explicit `MAGPIE_API_URL`, `MAGPIE_API_KEY`, `MAGPIE_MODEL` and `ANYWHERE_STATE_DIR` for the hosted Pi worker. Existing shared model/provider configuration remains Magpie-owned. Do not paste management secrets into web/iOS. For existing gateway transcript access, choose server-only `MAGPIE_ADMIN_URL`/`MAGPIE_ADMIN_KEY` with the native cookie name (e.g. MAGPIE_ADMIN_COOKIE_NAME=magpie_web_3430), or an explicitly approved read-only `MAGPIE_ARCHIVE_SSH_HOST` and container. HTTP uses Magpie's native cookie, not inference bearer authentication; a public HTTP Basic ingress may need a different approved access path. The SSH option calls the loopback admin API on its owning host and keeps the key there. Verify actual recording/session headers/retention and inspect refresh errors. The bounded viewer is not complete indefinite history. Semantic setup is in semantic-search.md.

## Project and device

Use web Settings to create a project, its thread, and an optional device/source. A source describes a product/harness integration; it does not launch that product merely by registration. Create a session binding with its native session identity. The response returns `gatewaySessionId`; native requests must carry it through the supported `X-Magpie-Session` header to join central evidence to the intended project/thread.

Issue a scoped token whose subject is the source ID and project grants are only the intended projects. Source tokens cannot configure arbitrary resources or mint broader tokens. The admin token is for configuration and is not a runtime connector credential.

## CLI and MCP

Set explicit `ANYWHERE_URL` and `ANYWHERE_TOKEN`, or a private current-user JSON file at the path documented by `npm run cli -- help`. A local HTTPS origin is required except explicit loopback HTTP. URLs cannot contain credentials/query/path fragments. Mutations are attempted once; request IDs support safe reconciliation rather than implicit repeats.

```bash
npm run cli -- context search 'the idea from my phone' --project <project-id> --json
npm run cli -- context catchup --project <project-id> --consumer <native-session-id> --json
npm run cli -- context ack --project <project-id> --consumer <native-session-id> --through <cursor> --json
npm run cli -- mcp --project <project-id> --consumer <native-session-id>
```

MCP stdio emits protocol JSON only. Shared configuration installation remains Magpie-owned; no script auto-edits the user's shared MCP/skills/providers.

## Native Pi extension

See extensions/README.md. The extension binds native session metadata, injects only the configured Magpie session header and exposes scoped recall. It does not upload transcripts, change provider/model or install itself automatically. Configure an explicit source/project/thread/core and protected token; keep configuration outside the product source.

## Native runtime connector

Register an enabled source and a project workspace target with `config.sourceId` and `config.nativeTargetId`. A direct source target instead requires `config.projectId` and nativeTargetId. Advertise only real capabilities, e.g. runtime.prompt. The connector uses a private local whitelist JSON: `{sourceId,binary,targets:[{id,agentId,cwd?}],timeoutMs?,env?}`. Binary is an explicit absolute Herdr path; agentId names the native pane/agent. It never evaluates server-supplied shell text.

Use a token whose subjectId equals sourceId, then `npm run cli -- connector --connector-config <private-file>`. It makes outbound claims to the core; no public Mac listener is needed. Prompt-to-native work is implemented. Interactive terminal pixels/keyboard protocol is not implemented. Native execution with no cancel protocol cannot be locally marked stopped while it may still run; inspect the native target.

## Socials

Set ANYWHERE_OWNER_ID and a protected base64 32-byte ANYWHERE_CHANNEL_KEY to enable encrypted channel state and supervision. Store Telegram bot tokens through a protected environment reference. WeChat QR pairing stores account credentials encrypted. Create connection resources under Socials and use Connection for status/reconnect/QR login. QR login does not approve project access; bind the actual sender/chat to a selected thread explicitly. Outbound replies require `outboundEnabled:true`.

Current connector-specific configuration and limits are in social-setup.md. Telegram long polling works without a public webhook. If selecting webhook mode, explicitly configure the platform webhook to `/channels/telegram/<connection-id>/webhook` with its protected secret; the application never changes platform webhooks merely by reading configuration. WeChat initial support is iLink direct text; Official Accounts and WeCom are separate protocols.

## Native iOS

Generate DTOs with `npm run contracts`, then `python3 -I ios/scripts/generate-models.py` using its explicit schema/output flags. XcodeGen project settings are under ios/project.yml. `ios/scripts/verify.sh` builds using the selected installed Xcode/SDK. An unsigned simulator binary cannot access Keychain. For a usable local simulator build, enable Xcode's local signing with an existing development-team setting; do not hand-resign arbitrary entitlements or add plaintext storage fallback. Physical-device distribution requires its actual signing/provisioning workflow.

No simulator runtime is downloaded. The initial app's native core/contract tests pass and it compiles for simulator architectures. A current simulator automation service failure prevented full UI-test completion; direct signed launch was inspected separately.

## Not configured by implementation

No production rollout, real Telegram/WeChat pairing/send, original Magpie recorder change, new provider/model selection or account purchase has been performed. These are explicit operational steps with observable acceptance, not implied by local controlled-server tests.
