# Open WebUI with Anywhere

Open https://openwebui.example.com. This is the official Open WebUI0.12.4 application on your server, with the Anywhere integration installed through its supported Function API.

## Access

Choose **Continue with Nexora** and use the existing Nexora account at https://identity.example.com. An active Nexora browser session signs in without another password prompt. Open WebUI's separate password authentication and password form are disabled; the old `owner@openwebui.local` bootstrap login is retired. No Nexora password was copied or changed. The existing Chrome task group `Open WebUI Anywhere` is signed in through Nexora. Public signup and automatic email merging are disabled; only the explicitly linked account can call the bridge.

The migration links Nexora's exact issuer/subject to the original Open WebUI UUID. Chats, the existing admin role and Anywhere mappings remain attached to that same UUID. Signed profile claims update display name/email only after the subject link matches. Unverified email is never used to join accounts. Signing out of Open WebUI is application-local and keeps the central Nexora session active. Protected historical bootstrap material remains only for explicit paired rollback, never normal sign-in.

Select **Anywhere / Discuss** for memory-backed conversation, or **Anywhere / Work** for hosted Pi execution. Both use Anywhere's existing memory and Magpie inference configuration. Work executes on the existing server without requiring the Mac to remain connected. The adapter forwards the new raw user turn once into a retained Anywhere thread, rather than replaying the entire Open WebUI history.

For iPhone, open the HTTPS site in Safari and use Share → Add to Home Screen. On Mac, use the browser or install the web app. The shipped manifest uses standalone display mode. This is a PWA deployment; no separate native iOS/Mac application was built or installed.

## Voice and current acceptance boundary

A visible native switch beside the composer and inside the listening panel selects **Phone call** or **I speak → text**. Mode selection never opens the microphone. Press **Start listening** to begin and **Stop listening** to end capture. The mode defaults to text on a full reload.

- **Phone call:** continuous native silence detection/transcription and spoken assistant replies.
- **I speak → text:** continuous speech input with pure-text assistant replies; speaking during a generated response queues another turn instead of interrupting it. The separately labeled one-shot dictation control can insert speech into a draft whenever needed.

Both modes reuse bundled local Whisper base transcription and Open WebUI's native capture/chat flow. Phone call uses existing browser speech synthesis. Changing mode while listening preserves capture, cancels current/pending playback, and invalidates stale speech; switching back voices only future responses. Selecting Stop while microphone permission is pending prevents late permission results from reopening capture. Global automatic read-aloud outside listening is suppressed; explicit manual Read Aloud remains available.

Corrected 2026-10-29: Phone call replies in Chinese, Japanese or Korean were silent on Mac Chrome because the native call overlay gave them to the default English voice (Samantha), which ends in about 110 ms with no sound while reporting a normal utterance end. The call overlay now sets the utterance language and prefers an installed matching voice (`chooseSpeechVoice`). On the user's Chrome the same Chinese reply measured 110 ms before and 2.8 s with `zh-CN` Eddy after. Start/end events alone are not evidence of audible speech; the harness now also requires at least 400 ms of speech. End-to-end preview and public HTTPS tests fed synthetic audio through the native recorder, real deployed ASR and Anywhere backend: text mode emitted no speech; Phone call completed native speech playback with utterance start/end and no error. Each test observed two real transcriptions and two real chat completions. The selected controls remained visible at390px with no horizontal overflow. Synthetic input bypassed this machine's stalled native microphone harness; it did not replace ASR or TTS. The user reports real microphone transcription works. No microphone permission was auto-granted, and no iPhone device, locked-screen/background calling or human-audible output acceptance is claimed. Existing tabs require a full reload to load the new frontend.

## Verified target behavior

- HTTPS, authenticated owner access, disabled signup, secure response headers, health/readiness and the two Anywhere model choices.
- Real Chrome Discuss returned `Anywhere integration ready.` through retained Anywhere run `a10d3487-e61c-4b3b-88ab-1d9796b15bb2`.
- Work created and read `openwebui-acceptance.txt` containing `voice-ready-20261028`; a later turn read the same file after service restart.
- A fresh Discuss chat retrieved the earlier Work contents through retained native Pi evidence and cited its exact session identity, without running commands.
- Saved chats, owner login, bridge mappings and working-directory continuity survived restart.
- Nexora SSO completed twice in the real browser. The OIDC issuer, subject and client audience matched; exactly one Open WebUI user remained with the same UUID/admin role/chat ownership. The old password endpoint returns403. A post-SSO Anywhere turn returned `Nexora unified login ready.`.
- Live browser Stop cancelled run `64627d1e-0b37-4f33-b125-2e9d946cb8e8`; exactly one matching run existed afterward.
- Target source hashes matched the reviewed release; private secret/mapping files remained0600. Open WebUI reports healthy with `unless-stopped` restart policy; existing Anywhere dependencies remain ready.
- A stopped-service snapshot's110manifest files restored into an isolated directory, with both `webui.db` and `mappings.sqlite3` passing integrity checks. A read-only probe created empty WAL/SHM sidecars in the original inspected backup; the verified restore copy contains precisely the original manifest members with unchanged bytes.

## Release and operations

Open WebUI: `/opt/openwebui/releases/voice-modes-20261029`, selected by `/opt/openwebui/current`. A five-file native Svelte patch adds the explicit voice-mode selector. Its provenance, exact source checksums and reproducible patch live in `integrations/openwebui/voice-ui/`. The compiled frontend is mounted read-only at `/app/build`; the official backend image below remains unchanged. Official Pyodide assets are preserved from that exact image rather than replaced by local build preparation. The OIDC client uses an exact registered callback, authorization code + S256 PKCE and public client authentication `none`; no client secret is copied. Discovery is explicitly configured at `https://identity.example.com/api/auth/.well-known/openid-configuration`. The existing Nexora identity service was used without changing its source, credentials or provider settings. Official Linux amd64 image:

`ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1`

The service binds loopback4880 and the dedicated nginx site provides HTTPS, WebSocket upgrades and unbuffered SSE. Data, stable session key, owner mapping and canonical schemas remain outside releases. The image's embedded Whisper cache was copied before mounting persistent data. Declared limits:3GiB RAM,2CPUs,512PIDs and three10MiB log files. Magpie/provider configuration was preserved.

The narrowly scoped Anywhere core release is `/opt/anywhere/releases/openwebui-cancel-20261028`. It preserves the prior native deployment and changes only five inspected modules for cancellation and exact request recovery. The runner receives only the provider-dispatch Stop guard; earlier local context-sizing/suppression work is outside this deployment. The original fenced activation helper waited for idle work, selected the new release and verified all four dependencies. Source/exact-payload tests and target hashes are separate evidence.

Restorable backup copy: `/opt/openwebui/backups/pre-final-manifest-copy-20261029`. Isolated restored state: `/opt/openwebui/backups/isolated-restore-verified-20261029`. The deployment retains the initial release and original snapshot. Follow `deploy/openwebui/README.md` for explicit stopped-service backup/restore, paired release selection and container recreation. No recurring backup schedule, off-host copy, host reboot recovery or cross-version database rollback has been established.

## Direct verification

`npm run verify` includes `scripts/verify-openwebui.sh`. Prepare a Python environment from `integrations/openwebui/requirements-test.txt` using an already installed Python and set `ANYWHERE_OPENWEBUI_PYTHON`, or use the repository root `.venv`. No Python/runtime download occurs in the verification command.

Final direct gate passed402unit tests,146PostgreSQL integration tests with4explicit skips,31web tests,34Pipe tests,33deployment/SSO tests,8existing Python tests and79Swift tests. The new tests reproduce lost-response recovery after500runs, cross-user denial, canonical schema validation, whitespace history, cancellation/completion races, safe Whisper-cache backup links and real nginx header inheritance. A clean copied source run passed the52Python tests; independent exact core-payload verification passed80tests. The installed architecture Map resolved the new integration sector and zero context findings. No CI, Git commit or push was used.
