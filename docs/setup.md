# Local setup and enrollment

## Core

Install the pinned dependency graph with `npm ci --ignore-scripts`. Pi's 1.1.0 family is pinned together through overrides because a mixed 1.1/1.2 graph breaks its public root SDK import. Build with `npm run build`.

Create a dedicated PostgreSQL17 database with pg_trgm/pgvector available. `ANYWHERE_MIGRATE=1` explicitly applies the initial schema. Set `ANYWHERE_DATABASE_URL` to that database. Development tests use `scripts/with-test-db.sh` to create a throwaway local cluster, never the production database.

Copy `.env.example` to a mode0600 local file. Replace owner/bootstrap values; use `openssl rand -base64 36` to generate a one-time bearer secret, and keep it out of logs. Start with `node --env-file=.env dist/interfaces/server.js`. After first bootstrap, remove `ANYWHERE_BOOTSTRAP_TOKEN` from the file; do not rotate/recreate credentials implicitly on startup. Core serves the built web UI on loopback port4875 by default.

Set explicit `MAGPIE_API_URL`, `MAGPIE_API_KEY`, `MAGPIE_MODEL` and `ANYWHERE_STATE_DIR` for remote Pi. `ANYWHERE_PI_AGENT_DIR` selects its ordinary native resource directory for configured skills, extensions and prompts. The hosted runner uses Pi1.1.0's SDK and native session manager, with per-thread working directories/sessions under `ANYWHERE_STATE_DIR/pi-sessions`. It resumes the thread's recent session; it does not invoke an interactive CLI pane. Both Discuss and Work receive core evidence from enabled projects in the authenticated owner scope before the first model request, then expose search/fetch for that owner. When one Magpie owner is configured, context_search also searches retained native Magpie sessions and context_read uses their exact agent/session IDs. Discuss answers/plans; Work enables the normal read/bash/edit/write tools in the persistent remote working directory without a native target. An explicitly selected native target instead uses its enrolled connector. Native Magpie search/read is separately authorized to the unique configured Anywhere owner.

Magpie owns the shared model/provider configuration. Current your server inference is `https://magpie-api.example.com/v1`; its catalog check returned200 with218models. Use its already configured model/key. Native direct model IDs omit an older local router's `cloud/` prefix. Public admin is `https://magpie.example.com/`, but **authenticated public admin access returned401 and remains unverified**. Current server-only transcript access preserves the approved direct official same-host `MAGPIE_ADMIN_URL=http://127.0.0.1:3430`, protected `MAGPIE_ADMIN_KEY` and `MAGPIE_ADMIN_COOKIE_NAME=magpie_web_3430`. Live29-session inventory and adoption passed on that configured path. The native launcher does not replace it with the failed public path; no ingress or Magpie credentials/configuration were changed.

Admin cookie authentication is separate from inference bearer authentication. Do not paste provider/admin secrets into web/iOS or add a gateway to bridge the two. An explicitly approved existing read-only SSH archive transport remains an alternative adapter capability; it calls the official loopback admin API on its owning host and keeps the key there. Verify endpoint access, actual recording/session headers/retention and refresh errors separately. The bounded viewer is not complete indefinite history. Semantic setup is in semantic-search.md.

## Current your server native runtime

The active core/web is a native Node process in dedicated detached Herdr session `anywhere`, served through Nginx at https://anywhere.example.com. The Mac can be off. Existing dedicated PostgreSQL and Gemma containers stay running on loopback5488/4890; native core listens on loopback4875. The earlier core container is stopped with restart disabled. Retained Compose core templates are for a separately reviewed installation or explicit rollback; do not start the full stack alongside the native core.

`/opt/anywhere/current/deploy/native-core.mjs` loads `/opt/anywhere/private/core.env`, selects `/opt/anywhere/state`, `/opt/anywhere/pi-agent` and `/opt/anywhere/current/web/dist`, translates legacy model paths to `/opt/anywhere/models`, and launches the compiled server with `/opt/anywhere/bin/node`. State, credentials and Pi resources remain outside release directories. The separate `/opt/anywhere/bin/pi` wrapper starts ordinary interactive Pi in its own Herdr pane/session with the same native resource directory and explicit Anywhere recall extension. Its protected `remote-pi-client.json` and `remote-pi-binding.json` live under `/opt/anywhere/private`. Hosted SDK and interactive CLI sessions retain independent ownership/history while fetching the same authorized core memory.

The dated native installer/configuration/activation helpers have production side effects and specific existing-runtime/release/backup/pane prerequisites. Review deploy/README.md before an authorized rollout; they are not restart commands. Detached Herdr persists across client disconnects. The dedicated root-owned `anywhere-herdr.service` is installed, enabled and active, starts only session `anywhere` and requests restart after5seconds. `HERDR_CONFIG_PATH=/opt/anywhere/private/herdr.toml` selects the committed `deploy/herdr.toml`, with the pane shell wrapper and `resume_agents_on_restore=true`. The wrapper restarts Node only in the inspected core pane persisted at `/opt/anywhere/state/core-pane`; other panes stay ordinary Bash. Actual acceptance through `deploy/verify-native-recovery.mjs` passed deliberate core SIGTERM and dedicated Herdr service restart after checking no pending/running application run and a finished Pi. Each recovered a new healthy core PID and the same original interactive Pi session file with ready/idle status. The script mutates production and needs an explicitly authorized recovery exercise; it is not a health-only check. No VM reboot or literal powered-off Mac test was performed, so reboot recovery remains unverified. These idle recovery checks do not establish replay of in-flight work. Native PDF extraction, English/Chinese screenshot OCR and speech transcription also passed with the actual host executables and existing/generated synthetic fixtures. A fresh quiesced native backup passed isolated database restore and encrypted off-host decrypt/hash verification; see deploy/README.md for its captured runtime/state/configuration and excluded model/OS bytes.

## Device and source

Use web Settings to create an optional device/source. A source describes a product/harness integration; it does not launch that product merely by registration. There are no projects: Anywhere ingests every Magpie gateway session for the owner into a thread of its own, so nothing needs to be bound by hand. Native requests carry the agent session id in the supported `X-Magpie-Session` header and Magpie records under it.

Issue a scoped token whose subject is the source ID. Source tokens cannot configure arbitrary resources or mint broader tokens. The admin token is for configuration and is not a runtime connector credential.

## CLI and MCP

Set explicit `ANYWHERE_URL` and `ANYWHERE_TOKEN`, or a private current-user JSON file at the path documented by `npm run cli -- help`. A local HTTPS origin is required except explicit loopback HTTP. URLs cannot contain credentials/query/path fragments. Mutations are attempted once; request IDs support safe reconciliation rather than implicit repeats.

```bash
npm run cli -- context search 'the idea from my phone' --json
npm run cli -- context catchup --consumer <native-session-id> --json
npm run cli -- context ack --consumer <native-session-id> --through <cursor> --json
npm run cli -- mcp --consumer <native-session-id>
```

MCP stdio emits protocol JSON only. Shared configuration installation remains Magpie-owned; no script auto-edits the user's shared MCP/skills/providers.

## Native Pi extension

See extensions/README.md. The extension injects the native session id as the Magpie session header and exposes owner-wide recall. It does not upload transcripts, change provider/model or install itself automatically. Configure the core URL, protected token and Magpie URL; keep configuration outside the product source.

## Magpie sessions

Anywhere ingests every Magpie gateway session of the owner automatically, about every five seconds: each session becomes a thread with a binding, and its retained text is read again only when the session's `updatedAt` or retained size changes. Admin `history list --json` shows the official inventory that feeds this. Nothing is adopted by hand and no session needs a project, source or directory mapping. Sessions that Magpie never recorded (the recorder keeps only requests that carry a client session, for seven days under a size cap) cannot be recovered. An unavailable inventory or an ambiguous owner is reported as an error rather than guessed. Search covers all of this evidence owner-wide.

## Native runtime connector

Register an enabled source and a workspace target with `config.sourceId` and `config.nativeTargetId`. A direct source target instead requires `config.nativeTargetId` on the source. Advertise only real capabilities, e.g. runtime.prompt. The connector uses a private local whitelist JSON: `{sourceId,binary,targets:[{id,agentId,expectedTerminalId?,cwd?}],timeoutMs?,env?}`. Binary is the explicit absolute installed Herdr/ohmyherdr path; agentId names the native pane/agent and expectedTerminalId pins the current terminal. Both finite and terminal connectors require an explicit absolute HERDR_SOCKET_PATH in env. The finite connector preflights readiness and target identity, verifies advancing completion, reads bounded CLI text and rechecks identity after reading. It never evaluates server-supplied shell text or retries uncertain work.

Use a token whose subjectId equals sourceId, then `npm run cli -- connector --connector-config <private-file>`. It makes outbound claims to the core; no public Mac listener is needed. Prompt-to-native work is implemented. For a separate live terminal, advertise terminal.observe/control and run terminal-connector using the same protected whitelist with an explicit HERDR_SOCKET_PATH; see terminal.md. The prompt connector does not become a terminal merely by choosing attach. Native execution with no cancel protocol cannot be locally marked stopped while it may still run; inspect the native target.

## Socials

Set ANYWHERE_OWNER_ID and a protected base64 32-byte ANYWHERE_CHANNEL_KEY to enable encrypted channel state and supervision. Store Telegram bot tokens through a protected environment reference. WeChat QR pairing stores account credentials encrypted. Create connection resources under Socials and use Connection for status/reconnect/QR login. QR login does not approve a sender; bind the actual sender/chat to a selected thread explicitly. Outbound replies require `outboundEnabled:true`.

Current connector-specific configuration and limits are in social-setup.md. Edit an approved conversation binding under Settings → Socials to choose Discuss or Work. Work with **Cloud Pi** stores `execution: {mode:'work'}` and needs no native target; an explicit enrolled destination adds `targetId`. Both modes fetch the binding's authorized core memory. Pairing does not select an execution target or grant additional memory access. Revision-controlled edits affect new admissions; replay preserves the original run's mode/optional target.

The current rollout saved the existing exact WeChat binding through revision CAS to revision4 with `mode:'work'`, owner-routed memory and no `targetId`. `memoryProjectIds` is no longer a Run or SocialExecution contract. Core memory queries use the active run’s authorized owner and enabled projects; native Magpie retrieval preserves exact agent/session identity. A fresh live WeChat acceptance is still needed after deployment. A new message through the real account is still needed to verify the complete hosted Work/reply path; the earlier native-only selection instructions are historical.

Telegram long polling works without a public webhook. If selecting webhook mode, explicitly configure the platform webhook to `/channels/telegram/<connection-id>/webhook` with its protected secret; the application never changes platform webhooks merely by reading configuration. WeChat initial support is iLink direct text; Official Accounts and WeCom are separate protocols.

## Native iOS

Generate DTOs with `npm run contracts`, then `python3 -I ios/scripts/generate-models.py` using its explicit schema/output flags. XcodeGen project settings are under ios/project.yml. `ios/scripts/verify.sh` builds using the selected installed Xcode/SDK. An unsigned simulator binary cannot access Keychain. For a usable local simulator build, enable Xcode's local signing with an existing development-team setting; do not hand-resign arbitrary entitlements or add plaintext storage fallback. Physical-device distribution requires its actual signing/provisioning workflow.

Native Registry includes connection status/reconnect, private WeChat QR/verification polling and revision-aware enablement after pairing, sender binding, and scoped token issue/revoke. Pairing state and issued tokens stay transient; provider/bot keys remain server-only. Conversation history exposes authenticated original file export and extraction provenance. Source credentials can bind their own native source.

No simulator runtime is downloaded. Swift core/contract tests and unsigned/signed simulator builds pass. The installed simulator service remains unreliable for launching/automation; direct launch from the earlier activation passed, but the updated completion launch hung and was stopped without resetting the simulator or replacing its runtime. No full native UI journey is claimed.

## Accepted operations and remaining boundaries

The selected your server origin is https://anywhere.example.com; protected client configuration targets it, existing grants/data were migrated and local core/Gemma were stopped. Earlier cloud container acceptance passed hosted Pi through official Magpie HTTPS, central archive/semantic recall, real PDF/OCR/audio and an isolated backup restore. The later ohmyherdr/social release accepted WeChat pairing, the exact direct sender grant and polling, plus read-only observation through the Mac's enrolled connector. Its record describes native-only Work and the prior container release; preserve those historical limits.

Current hosted Pi supports targetless Work and both modes use core memory. The dedicated native service is installed, enabled and active. Deliberate core exit and dedicated Herdr service restart recovered a healthy core and the same ready/idle interactive Pi session. No host reboot or literal powered-off Mac test was performed, so reboot recovery remains unverified. Actual native PDF/OCR/speech extraction passed on synthetic fixtures. The fresh native backup passed isolated database restore and encrypted off-host hash verification. An existing native agent has not received a live acceptance prompt merely because its inventory and read-only observation passed. Telegram bot credential/account acceptance, native iOS full device/UI/distribution and broader media/model quality evaluation remain separate unfinished checks. No Magpie source/recorder or provider/account/model change, account purchase or new simulator runtime follows from this setup.
