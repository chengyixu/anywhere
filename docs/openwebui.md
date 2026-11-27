# Open WebUI with Anywhere

Official Open WebUI with the Anywhere integration installed through its
supported Function API. Deploy the pinned image from `deploy/openwebui/`,
serve it at your own origin, and connect it to your Anywhere core.

## Access and accounts

Connect Open WebUI to your OIDC identity provider. The reference deployment
uses Nexora Identity. Open WebUI passes `prompt=select_account`
(`OAUTH_AUTHORIZE_PARAMS={"prompt":"select_account"}`), so an active identity
session shows the provider's account chooser (**Continue as …** in one click,
or **Use another account** to switch accounts without getting trapped on a
wrong-account 403). Password authentication, password forms and public signup
stay disabled; automatic email merging stays disabled. One explicitly linked
account can call the bridge: the deployment links your provider's exact
issuer/subject to the original Open WebUI UUID, so chats, the admin role and
Anywhere mappings remain attached to that UUID. Signed profile claims update
display name/email only after the subject link matches. Signing out of Open
WebUI is application-local and keeps the central identity session active.

Select **Anywhere / Discuss** for memory-backed conversation, or
**Anywhere / Work** for hosted Pi execution. Both use Anywhere's memory and
your Magpie inference configuration. Work executes on the server without
requiring any client machine to stay connected. The adapter forwards the new
raw user turn once into a retained Anywhere thread, rather than replaying the
entire Open WebUI history.

For iPhone, open your HTTPS origin in Safari and use Share → Add to Home
Screen. On Mac, use the browser or install the web app. The shipped manifest
uses standalone display mode; no separate native iOS/Mac application is
built or installed.

## Voice

A visible native switch beside the composer and inside the listening panel
selects **Phone call** or **I speak → text**. Mode selection never opens the
microphone. Press **Start listening** to begin and **Stop listening** to end
capture. The mode defaults to text on a full reload.

- **Phone call:** continuous native silence detection/transcription and
  spoken assistant replies.
- **I speak → text:** continuous speech input with pure-text assistant
  replies; speaking during a generated response queues another turn instead
  of interrupting it. The separately labeled one-shot dictation control can
  insert speech into a draft whenever needed.

Both modes use server speech-to-text through loopback Magpie
(`volcengine-sauc/seed-asr-2.0-duration`, Volcengine Seed ASR 2.0). Phone call
speaks through the server speech engine behind a loopback TTS adapter
(`deploy/openwebui/tts_adapter.py`, run by `anywhere-openwebui-tts.service`).
The stock call overlay keeps its two-second end-of-speech silence gate; empty
transcriptions are not sent to the chat. Server STT keeps
`BYPASS_PYDUB_PREPROCESSING=false` so iPhone/Safari `audio/mp4` (AAC)
recordings transcode before ASR.

## Verified behavior

- HTTPS, authenticated owner access, disabled signup, secure response
  headers, health/readiness and the two Anywhere model choices.
- Real browser Discuss and Work runs, retained memory recall across fresh
  chats with exact session citation, and cancellation.
- OIDC sign-in with an exact issuer/subject link; one Open WebUI user
  remains with the same UUID/admin role/chat ownership.
- Saved chats, owner login, bridge mappings and working-directory continuity
  across restarts; stopped-service snapshot restore with SQLite integrity.
- Voice-mode switching, server ASR on WebM/WAV/AAC samples and server TTS
  playback, verified through the live bridge without claiming human-audible
  or iPhone device acceptance.

## Release and operations

Open WebUI releases live under `/opt/openwebui/releases/` and are selected by
`/opt/openwebui/current`. The pinned official image is

`ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1`

The service binds loopback `4880` and the dedicated nginx site provides
HTTPS, WebSocket upgrades and unbuffered SSE. Data, stable session key, owner
mapping and canonical schemas remain outside releases. The image's embedded
Whisper cache is copied before mounting persistent data. Declared limits:
3 GiB RAM, 2 CPUs, 512 PIDs and three 10 MiB log files. Magpie/provider
configuration is preserved.

The frontend patch adds the voice-mode selector, the phone listening dock and
the composer Enter fix; its provenance, exact source checksums and
reproducible patch live in `integrations/openwebui/voice-ui/`. The compiled
frontend is mounted read-only at `/app/build`; the official backend image is
unchanged. The OIDC client uses an exact registered callback, authorization
code + S256 PKCE and public client authentication `none`; no client secret is
copied. Discovery is configured at your identity provider's
`/.well-known/openid-configuration`.

Follow `deploy/openwebui/README.md` for explicit stopped-service
backup/restore, paired release selection and container recreation. No
recurring backup schedule, off-host copy, host reboot recovery or
cross-version database rollback is included.

## Direct verification

`npm run verify` includes `scripts/verify-openwebui.sh`. Prepare a Python
environment from `integrations/openwebui/requirements-test.txt` using an
already installed Python and set `ANYWHERE_OPENWEBUI_PYTHON`, or use the
repository root `.venv`. No Python/runtime download occurs in the
verification command. The direct gate covers unit, integration, web, Pipe,
deployment/SSO and Swift tests, including lost-response recovery, cross-user
denial, canonical schema validation, cancellation/completion races, safe
Whisper-cache backup links and nginx header inheritance.
