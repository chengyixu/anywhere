# Anywhere social transports

`src/channels/index.ts` exports `ChannelManager`, `TelegramTransport`, `WeixinTransport`, `WeixinQrLogin`, the narrow `WeixinProtocol`, and all adapter types. The transports call the existing application admission service. They do not create an agent, select a model, or bypass Magpie.

The suites use controlled localhost HTTP servers and never pair real accounts or send real messages. Live account pairing, receiver acceptance, and cross-surface Magpie recall are separate deployment checks; their results belong in the owning workspace's operational evidence.

## Server wiring

Construct one manager in the server-owned worker, with durable state and protected secrets. Both services are mandatory; the library supplies no production in-memory fallback. Bind the application methods to their service instance:

```ts
import { ChannelManager } from '../channels/index.js';

const channels = new ChannelManager({
  state: channelState,
  secrets: channelSecrets,
  authorize: route => store.authorizeSocial(route),
  admit: input => store.admitSocial(input),
});

await channels.reconcile(await store.listResources(admin, 'social'));
// Reconcile again after a resource enable, disable, update, or removal.
// Stop the manager during server shutdown.
await channels.stop();
```

`admin` is a server-side authenticated, authorized principal. For multiple owners, supply the complete authorized connection set to a single manager or use separate managers and their corresponding resource sets. `reconcile` treats its input as the complete desired set: omitted connections stop. Conversation-binding resources made by `bindSocial` have `config.connectionId` and are skipped; only connection resources create receivers.

`enabled` must be true to resolve credentials or make transport requests. `outboundEnabled` defaults to false and enables sending only when explicitly true. `config.removed: true` stops the connection. The manager serializes configuration changes, aborts active polls/sends on stop, waits for them to settle, and releases account ownership. Completed run output remains in Anywhere when delivery is disabled or fails.

The resource config stores references, never token values. Supply environment variables to the protected secret store, not to web/iOS bundles. Illustrative references are `ANYWHERE_TELEGRAM_BOT_TOKEN`, `ANYWHERE_TELEGRAM_WEBHOOK_SECRET`, and `ANYWHERE_WEIXIN_BOT_TOKEN`; they are resource-selected names, not automatically read library settings. PostgreSQL configuration and the encrypted store's 32-byte encryption key belong to the host bootstrap. Keep that key outside resource config, protect it separately, and preserve it for restore. A missing or undecryptable secret must fail explicitly.

## Durable adapter interfaces

These are the exact signatures in `src/channels/types.ts`:

```ts
interface PollCheckpoint {
  cursor: string;
  lastEventAt?: number;
}
interface ChannelStateStore {
  confirmIdentity(connectionId: string, accountId: string): Promise<boolean>;
  acquireLease(key: string, holder: string, ttlMs: number): Promise<boolean>;
  renewLease(key: string, holder: string, ttlMs: number): Promise<boolean>;
  releaseLease(key: string, holder: string): Promise<void>;
  loadCheckpoint(key: string): Promise<PollCheckpoint | null>;
  commitCheckpoint(key: string, holder: string, checkpoint: PollCheckpoint): Promise<void>;
}
interface WeixinAccount {
  accountId: string;
  token: string;
  baseUrl: string;
  scannerId?: string;
}
interface ChannelSecretStore {
  resolve(credentialRef: string): Promise<string | null>;
  loadPeerToken(accountKey: string, peerId: string): Promise<string | null>;
  savePeerToken(accountKey: string, peerId: string, token: string): Promise<void>;
  saveWeixinAccount(credentialRef: string, account: WeixinAccount): Promise<void>;
}
```

The account argument to `confirmIdentity` is the fully qualified key, such as `telegram:123` or `wechat:<ilink_bot_id>`. Confirm it atomically once per connection; a changed identity returns false and requires an explicit account reconnection decision. Checkpoints and leases use that same key, preventing two differently named connections from polling one bot/account.

`acquireLease` atomically acquires an absent/expired lease; a current other holder returns false. `renewLease` extends only a current, unexpired lease with the exact holder and returns false on any loss. It must never reacquire an expired lease. `releaseLease` deletes only the matching holder. `commitCheckpoint` must atomically verify and lock the unexpired matching lease before writing the checkpoint. The receiver uses a 120-second lease, renews every 40 seconds, and checks ownership before media/intake and acknowledgement. Use database time for expiry and fence checkpoint writes in PostgreSQL.

`cursor` is the next Telegram numeric offset encoded as a string or the opaque iLink `get_updates_buf`. `lastEventAt` is local observation time in Unix milliseconds, not a provider's message creation time. The cursor advances only after permitted messages have committed to durable admission. A rejected sender or unsupported event needs no run and can be acknowledged. A failed grant lookup, extraction, credential-store write, admission, or checkpoint commit keeps the cursor for replay. Admission must transactionally recheck grants and deduplicate `(connectionId, eventId)`; it returns canonical `SocialAdmission` from `src/domain/ports.ts`.

`resolve` returns only the raw bot credential, including after `saveWeixinAccount`: if the secret store serializes the account record as JSON, deserialize it and return `account.token`, not the JSON text. `PostgresChannelSecrets.saveCredential(ref, token)` encrypts a generic credential with AES-256-GCM. Resolution checks that generic value first, then a stored Weixin account token, then the explicitly supplied environment. A corrupt encrypted value fails instead of falling through to an older credential. References use uppercase letters, digits and underscores, beginning with a letter. Protect both account records and peer context tokens at rest. Peer tokens are scoped by qualified account key and sender ID; do not combine namespaces with ambiguous string concatenation. Returned secrets must never enter status, logs, `Resource.config`, or `SocialInput.replyState`.

`ChannelDependencies` requires `state`, `secrets`, `authorize(route): Promise<boolean>`, and `admit(input): Promise<SocialAdmission>`. `SocialRoute` is the canonical `SocialInput` pick of `connectionId`, `platform`, `senderId`, `chatId`, `topicId`, and `topicKind`. A false grant denies the event before media or model work. Lookup failures preserve the event for replay. QR scanning does not create any sender/project grant.

## Manager and delivery API

```ts
new ChannelManager(dependencies, { telegram?: TelegramOptions, weixin?: WeixinOptions })

configure(config: ChannelConfig, options?: { poll?: boolean }): Promise<ChannelStatus>
reconcile(resources: Resource[], options?: { poll?: boolean }): Promise<ChannelStatus[]>
disable(connectionId: string): Promise<void>
remove(connectionId: string): Promise<void>
stop(): Promise<void>
status(): ChannelStatus[]
pollOnce(connectionId: string): Promise<PollResult>
send(connectionId: string, request: SendRequest): Promise<SendOutcome>
acceptTelegramWebhook(connectionId: string, secret: string | undefined,
  update: unknown): Promise<{ status: number; code?: string; result?: PollResult }>
```

Each transport also exposes `start({poll?: boolean})`, `stop()`, `status()`, `pollOnce()`, and `send()`. Start runs long polling by default; `{poll: false}` is the controlled/manual polling mode. Stop before restarting a receiver whose loop has terminated. `ChannelStatus.state` is `disabled`, `connecting`, `ready`, `degraded`, or `reconnect_required`; status includes safe codes, capability names, confirmed account ID, and the last observed event time. Weixin startup confirms configured QR identity and local readiness; iLink has no `getMe`, so the first successful poll establishes server credential acceptance.

`SendRequest` is `{deliveryId, senderId, chatId, text, topicId?, topicKind?}`. Reconstruct it from a claimed durable delivery's canonical route/reply state, not an arbitrary public request. Sending repeats authorization and requires both a live receiver lease and `outboundEnabled: true`.

`SendOutcome` is `{state: 'accepted' | 'failed' | 'unknown', externalIds: string[], code?, retryAfterSeconds?}`. Accepted means the provider accepted the API request; it does not prove receipt or read status. Keep every already accepted chunk ID even when a later chunk fails. `failed` means known rejection or failure before send; a timeout, disconnect, malformed success response, or server failure after dispatch is `unknown`. Neither transport retries sends. The worker must persist the returned state and avoid repeating unknown deliveries. Telegram 429 includes `retryAfterSeconds`; any deliberate retry of a rejected multipart delivery must account for its already accepted chunks. A complete iLink `ret: 0` response may have no server ID and legitimately returns an empty `externalIds` list.

## Discuss and Work

An approved conversation defaults to Discuss. Both Discuss and Work fetch retained core memory across the authenticated owner's enabled projects before the first model request, and expose search/fetch for further recall. When the server has one configured Anywhere owner, hosted Pi also searches Magpie's retained native sessions and reads them by their exact agent/session identity. Discuss answers and plans. Work defaults to ordinary remote Pi with its normal read/bash/edit/write tools and persistent working directory. It works while the Mac is off.

In web Settings → Socials, edit the approved **conversation binding** (the record with a project parent), choose **Execution mode → Work**, keep **Cloud Pi** as the execution location, and save. A registered native agent is an optional location. The account's Connection dialog manages pairing. Saving uses the current revision; conflicts require a fresh read. Native iOS and CLI use the same canonical execution contract.

Binding config stores `execution: {mode: 'work'}` for remote Pi; memory routing comes from the authenticated owner, without project selector IDs. An explicit native selection adds `targetId: '<registered-resource-id>'`. Discuss stores `{mode: 'discuss'}` and uses the same owner memory scope. `POST /api/socials/bindings` accepts optional execution for creation; subsequent changes use revision-controlled resource PATCH. A work target must belong to the binding project and have enabled source/device ancestry. Route identity and destination cannot change through generic edits. Each admitted message snapshots its mode and target; replay of an already admitted event always returns its original run and never turns old discussion into work. A completed, failed, cancelled or unknown run produces one reply intent; uncertain native execution is never automatically repeated.

For an existing native Herdr/ohmyherdr source, the private local connector whitelist pins each target to its pane and expected terminal identity. Finite work checks native readiness before dispatch, verifies an advancing completion sequence and returns a bounded, labelled terminal observation. This is not a guaranteed complete native final-message export. Busy/blocked/replaced agents do not silently receive work. Terminal observation/control remains a separate explicit capability.

## Telegram configuration

An admin creates a `Resource` with `kind: 'social'`, then binds approved sender/chat/topic tuples to an authorized project and thread through `POST /api/socials/bindings`.

```json
{
  "kind": "social",
  "name": "Telegram",
  "enabled": false,
  "config": {
    "platform": "telegram",
    "credentialRef": "ANYWHERE_TELEGRAM_BOT_TOKEN",
    "intake": "polling",
    "outboundEnabled": false
  }
}
```

In the web connection dialog, keep the Telegram connection disabled, enter the bot token in the password field, and select **Save credential**. The authenticated owner-admin request uses `POST /api/socials/:id/telegram/credential` with `{token}` in the protected request body. The password field clears immediately on submission or close; the token never enters resource configuration, URLs, browser storage, or logs. Closing or unmounting the dialog ignores any late response. A save already accepted by the server may still finish; reload the connection before editing again.

The server verifies identity with Telegram `getMe`, saves the token under a new encrypted reference, and updates only `accountId` and `credentialRef` using the original resource revision. A concurrent edit, enable, or competing save produces a revision conflict instead of overwriting that edit. The dialog passes the authoritative returned `Resource`, including its new revision, to the resource editor. Missing server credential setup returns explicit unavailability; a failed verification does not patch the resource. No test message is sent.

Enable intake and outbound delivery separately after credential and binding setup. Telegram `getMe` verifies account identity. The receiver uses grammY 1.46.0's `Api` without `Bot.start()` so Anywhere owns the durable acknowledgement boundary. It requests ordinary `message` updates and uses plain text replies. Edits, channel posts, anonymous `sender_chat` messages, bot senders and callbacks are unsupported. Groups require each sender and exact conversation/topic tuple to be bound; there is no allowlist fallback. Forum topics use `topicKind: 'message_thread'`; channel direct-message topics use `topicKind: 'direct_messages_topic'`. IDs are retained as strings in canonical inputs. Reply parameters preserve the topic kind.

After seven days of inactivity Telegram can randomize update IDs, so the adapter polls without the old offset and commits a newly observed offset. Local last-event time governs this reset. Replies split at 4096 UTF-16 code units without dropping whitespace or dividing surrogate pairs. Parse mode is omitted.

For webhook intake use `intake: 'webhook'` and `webhookSecretRef`. Explicitly configure Telegram's webhook externally under the administrator's requested scope; this library does not set/delete webhooks. A polling account must have no active webhook. Mount a verified route that reads `X-Telegram-Bot-Api-Secret-Token`, calls `acceptTelegramWebhook`, and returns its status. Wrong secrets return 401; durable intake failure or concurrent intake returns 503 for Telegram redelivery. Return 200 only after successful intake, denial, or unsupported-event handling. Webhook events can arrive out of order, so admission deduplicates them without dropping lower IDs against a polling cursor. Register one ingress endpoint for the lease-owning receiver.

## Weixin / iLink setup

This adapter is for the Tencent personal Weixin/iLink bot protocol. It does not impersonate WeCom, Official Accounts, or a generic WeChat group connector. Supply the app ID and client version explicitly; the inspected reference uses app ID `bot`, version `2.4.10`, and bot type `3`.

Use a `WeixinQrLogin({credentialRef, appId, clientVersion}, secrets, options?)` only for an authenticated administrator's explicitly requested pairing. `begin()` posts `local_token_list: []` to the fixed official QR endpoint and returns `{status:'wait', qrcodeUrl}`. Show that pairing display only to the requesting admin. `poll(verifyCode?)` performs the QR status long poll, retaining a pending code across transient failures and clearing it when scanned. States include `need_verifycode`, `verify_code_blocked`, `scaned`, `expired`, `scaned_but_redirect`, `binded_redirect`, and `confirmed`. An expired or blocked flow needs a new explicit `begin()`. `binded_redirect` reports the upstream state; it does not invent credentials or mark an account ready. `cancel()` aborts requests and clears private pairing state.

The web dialog renders the sensitive QR payload locally as a PNG using the installed `qrcode` package. It never opens a third-party QR renderer or publishes a pairing link. Closing or unmounting clears the QR, verification code, status and errors, and sends authenticated `POST /api/socials/:id/wechat/cancel` with `{loginId}`. If the initial login response arrives after close, that returned session is cancelled too. Server cancellation is caller scoped and idempotent; a cancelled or superseded poll cannot start a resource update. An update already dispatched may finish, so refresh the saved connection before editing. Replacing a login or stopping the control also cancels a pending `begin()`; sessions expire after five minutes.

Confirmation refreshes the saved resource and passes its authoritative revision to the editor. A failed or missing refresh stays visible with an explicit retry, without repeating confirmation. Pairing never enables polling or outbound delivery. Overlapping confirmation polls share a single finalization and repeated confirmed polls do not update the resource again.

Confirmation stores `{accountId, token, baseUrl, scannerId?}` through `saveWeixinAccount`; the result exposes only `{status:'confirmed', credentialRef, accountId, baseUrl, scannerId?}`. Use those safe fields in the connection config, and create the sender/project binding separately. The scanner ID does not grant access automatically.

```json
{
  "kind": "social",
  "name": "Weixin",
  "enabled": false,
  "config": {
    "platform": "wechat",
    "credentialRef": "ANYWHERE_WEIXIN_BOT_TOKEN",
    "accountId": "<confirmed ilink_bot_id>",
    "baseUrl": "https://ilinkai.weixin.qq.com",
    "appId": "bot",
    "clientVersion": "2.4.10",
    "outboundEnabled": false
  }
}
```

Default trusted host is exactly `ilinkai.weixin.qq.com`. If a verified regional iLink host is needed, add its exact hostname to server-owned `WeixinOptions.trustedHosts`; never derive that list from an upstream redirect or a sender message. QR redirect and confirmed API URLs require HTTPS with no credentials, nondefault port, path, query, or fragment. Automatic HTTP redirects are forbidden. An untrusted destination fails before any credential/QR request is sent to it. Network errors remain errors rather than becoming an invented waiting state.

The receiver sends authenticated POST `getupdates` with the durable `get_updates_buf`, iLink app/version headers, random base64 decimal UIN, and `base_info`. Successful receive/send responses may omit the protobuf-default `ret: 0`; explicit nonzero `ret` or `errcode` still fails. It accepts complete direct user messages addressed to the configured account. Group, wrong-recipient, bot, partial, tool-call and unsupported events create no fabricated inputs. Numeric `message_id`, `msg_id`, and `svr_id` are scanned and validated as uint64 strings before JSON parsing; fractional, exponential, negative, and overflowing identifiers fail without silently rounding. String identifiers also preserve bounded opaque values and empty protobuf defaults, with a 256-character limit and no ASCII whitespace or control characters.

For approved text input only, `context_token` is stored in the protected account/peer namespace before durable admission, and `replyState` contains only `{accountId}`. Sending requires the current protected peer token and does not guess one or use an account token as its substitute. `client_id` is stable as `${deliveryId}:${chunkIndex}`; this is correlation, not a claim of server-side exactly-once sending. Replies split plain text at 4000 UTF-16 code units. Session error `-14` stops intake and reports `reconnect_required`; a deliberate QR reconnect is needed. Long-task results remain readable in Anywhere when reply credentials expire.

## Media capability

Direct text receive/send works without a media dependency. No voice decoder, OCR, CDN downloader, media retention store or outbound media upload is implied. Default Weixin capabilities are `text.receive` and `text.send`; no groups or voice capability is advertised. Telegram additionally declares groups and topics.

The deployed server wires `createSocialMedia` into authorized transport intake. Telegram photos, allowed documents and short audio/voice originals use exact HTTPS api.telegram.org download paths, no redirects,10MiB bounded streams and the existing project-scoped AttachmentStore/extraction pipeline. Canonical SocialInput carries attachmentIds into durable runs. One durable event reservation plus a dedicated advisory lock prevents duplicate download/retention; cached results are checked before retrieval. Captions are preserved. Denied senders trigger no download/extraction/model call; grants are rechecked before download, retention and admission. Cancellation known to precede attachment creation releases its reservation for replay; uncertain retained writes remain pending for deliberate inspection. Migration003 adds only the social-media reservation table.

Media hooks return legacy string or `{text?,attachmentIds}` and receive explicit route/event/message identity. WeChat provider-supplied voice text is labeled as such; encrypted CDN original retrieval is not implemented and is explicitly marked omitted/not retained. Unsupported Telegram content preserves caption plus an omission notice. No outgoing media or groups are implied by WeChat text capabilities. Controlled integration tests cover webhook replay through actual PostgreSQL admission and worker source assembly; no real social account/media acceptance is claimed until the account holder pairs and approves the sender route.

## Verification and source attribution

Run the owned scope from the repository:

```sh
node --import tsx --test src/channels/*.test.ts src/interfaces/social-control.test.ts
npm run typecheck
# Use the already installed Chrome executable; do not download a browser.
PLAYWRIGHT_CHROMIUM_EXECUTABLE="$CHROME_EXECUTABLE" node --import tsx --test web/tests/social-controls.test.ts
# Optional isolated local PostgreSQL exercises the same social-control CAS cases.
bash scripts/with-test-db.sh node --import tsx --test src/interfaces/social-control.test.ts tests/channel-state.test.ts
```

The preserved and expanded suites cover admission replay, failed checkpoints, failed secret persistence, exact route grants before extraction/send, account identity changes, duplicate receiver leases, lease expiry, Telegram topic routing and week-idle resets, webhook secret/commit behavior, text fidelity and partial sends, Weixin uint64 IDs/session expiry/ret-only sends, QR POST/verification/redirect handling, disabled resource lifecycle, and shutdown cancellation. The local in-memory implementations exist only in test files and implement the same injected ports.

The narrow iLink wire and QR adaptation was reviewed from saved Tencent `openclaw-weixin` source/reference material under the workspace's `artifacts/wechat-references-2026-10-14/source-00yKCn/tencent` and `artifacts/social-source-2026-10-14/tencent-weixin-files-9ot_cr_9`. Copyright (C) 2026 Tencent; MIT permission and warranty notice are preserved in `src/channels/weixin-protocol.ts`. Upstream source was read, never executed. Its OpenClaw runtime, allowlist fallback, pairing grants, retry behavior and permissive redirects are not part of this adapter. Telegram uses the installed pinned grammY 1.46.0 API.
