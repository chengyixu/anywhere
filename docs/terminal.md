# Native terminal access

The deployed web terminal is separate from finite prompt dispatch. In a thread choose **Open terminal**, select a registered terminal target, then **Observe terminal**. Read-only observation is the default. Release observation before selecting **Keyboard control** and **Acquire control**. No takeover flag is exposed. The native SwiftUI terminal uses pinned SwiftTerm ANSI rendering with the same explicit observation/control/release lifecycle; its core and signed SDK build are verified, but the unavailable installed simulator prevents a full native UI journey.

The existing `work` and `attach` run modes remain finite registered prompt dispatch, with bounded selected source attachments. Opening a live terminal does not submit a run, migrate a harness session or upload its transcript as shared context. Terminal screen bytes are ephemeral transport data.

## Enroll a native terminal

Create a source (optionally under a device) and either a direct project-bound source target or a workspace target under its project. The direct source config is `{projectId,nativeTargetId}`. A workspace uses project parent and `{sourceId,nativeTargetId}`. Advertise only real `terminal.observe` and/or `terminal.control` capabilities. `terminal.attach` alone does not grant live control. Resource identities are globally scoped; a native pane such as `w1:p1` is meaningful only on its selected source/server.

Issue a project-scoped Anywhere token with subject equal to that source ID. Store the client connection and connector whitelist in private0600 regular files. The whitelist uses the same canonical ConnectorConfig as finite dispatch:

```json
{
  "sourceId": "source-id",
  "binary": "/absolute/path/to/ohmyherdr",
  "targets": [{"id": "selected-native-target", "agentId": "explicit-pane-id", "cwd": "/selected/workspace"}],
  "env": {"HERDR_SOCKET_PATH": "/absolute/path/to/the/selected/server.sock"},
  "timeoutMs": 10000
}
```

Run the outbound connector on the enrolled machine, with its scoped protected client configuration:

```bash
ANYWHERE_CONFIG=/private/client.json npm run cli -- terminal-connector --connector-config /private/whitelist.json --poll-ms 250
```

The connector opens literal `terminal session observe|control <target> --cols N --rows N` commands in the matching installed Herdr binary. It never starts an inbound Mac listener or evaluates server-supplied shell commands. Socket path and native targets are explicit owner configuration. Stop the connector to make those targets unavailable; it releases its CLI wrappers without killing native agents. Process persistence on that machine is an explicit operations choice, not silently installed by enrollment.

## Protocol and limits

Canonical schemas live in src/contracts/terminal.ts. Authenticated routes:

- POST `/api/terminals` opens `{requestId,projectId,threadId,targetId,mode,cols,rows}`.
- GET `/api/terminals/:id?after=N` returns session state and ordered base64 ANSI frames.
- POST `/api/terminals/:id/input` accepts one command identity plus text or resize dimensions.
- POST `/api/terminals/:id/close` releases the session.
- Source-authenticated POST `/api/runtime/:sourceId/terminals/claim` grants one ephemeral lease.
- Source-authenticated POST `/api/runtime/:sourceId/terminals/:id/exchange` carries frames and consumes a bounded command batch once.

Every operation reauthenticates current token/grant, selected project/thread/source/target and enabled ancestry. The stored creator and claiming connector grants are also checked. Creator subject owns read/control; an administrator can release without inheriting control. A source token must identify its source and explicitly hold the project grant. Target aliases cannot acquire a second controller for the same native target.

Sessions are memory-only, at most20,15minutes hard lifetime,30seconds viewer idle and10seconds connector heartbeat deadline. Frames have safe integer sequence numbers, a required initial full screen, strict base64, at most256KiB decoded per frame/batch,256 retained frames/2MiB ring, and bounded HTTP envelopes. Inputs are at most8192 UTF16 units,64 queued commands/64KiB UTF8. Overflow, lag, invalid frames, revocation or disconnect ends unknown; no old full screen is silently substituted. Broker/server restart invalidates all sessions and requires explicit reopen.

Herdr acknowledges neither application of each key nor completion of commands through this stream. A successful exchange means delivery to the wrapper, not that the native application executed it. Ambiguous exchanges/input are never replayed or silently reattached. Close sends release/EOF and reaps only the selected CLI wrapper. Web output cannot invoke clipboard, hyperlinks, title changes or device-generated keystrokes; native delegates ignore clipboard/open-link/device-response output.

## Acceptance

Controlled subprocess/HTTP and browser tests verify actual ANSI cursor/color updates, read-only behavior, explicit acquisition, malformed/gapped/oversized frames, grant revocation, parent disable, input uncertainty, cancellation and late-open cleanup. An opt-in real Herdr integration test uses only an explicitly selected disposable session (`tests/terminal-live.test.ts`).

On2026-10-16 actual cloud HTTPS → outbound Mac connector → isolated Herdr observe/control/resize/release passed. The public website displayed full ANSI frames and the output of one explicit synthetic command. No user pane was altered. The temporary connector was stopped, credential revoked, source disabled and disposable server shut down afterward. Enroll a chosen real source before expecting a live production target; registration alone is not an online heartbeat. Earlier automatic-approval relay-block records are historical.
