# Verification boundaries

The committed source gate runs guards, generated contract validation,
TypeScript checks, unit/adapter tests, isolated PostgreSQL integration,
production builds, web API and social browser tests, Python generation tests
and Swift package tests. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an already
installed Chromium/Chrome binary for the browser boundary; the command never
downloads one. Compose parser tests need an installed Docker Compose CLI
(`ANYWHERE_COMPOSE_BIN` may select its path); the daemon is not required for
parser checks. Browser tests use installed Chromium; iOS builds use installed
Xcode/SDKs only. No CI/provider status service is required.

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/already-installed/chromium npm run verify
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/already-installed/chromium npm run test:browser -- --workers=2
DEVELOPER_DIR=/path/to/installed/Xcode.app/Contents/Developer bash ios/scripts/verify.sh
```

Verification creates isolated local databases, uses controlled protocol
servers and inspects real compiled client/API behavior. No production DB, live
bot sends or account pairing occurs in automated tests. Existing
model/provider credentials and live account eligibility are separate
acceptance boundaries.

## What has been accepted where

- **Source gate.** Guards, contract generation, typecheck, unit/adapter
  suites, isolated PostgreSQL integration, builds, web API/social browser
  tests, Python generation tests and Swift package tests pass on a clean
  staged source snapshot with dependencies installed offline from
  package-lock. Test counts in older records predate later suites; run the
  current gate for the current number.
- **Live deployment.** A Linux rollout passed the direct source gate, live
  TLS, hosted Pi through official Magpie HTTPS, central archive replay,
  semantic recall, SSE/auth checks, real PDF/bilingual OCR/audio extraction,
  all-original SHA256 checks, core/dependency restart and an isolated backup
  restore with off-host decrypt/hash verification.
- **Open WebUI.** Real browser Discuss/Work, retained cross-chat memory with
  exact session citation, cancellation, SSO with exact issuer/subject
  linking, restart persistence and stopped-service snapshot restore passed;
  voice-mode switching and server ASR/TTS passed synthetic and real-sample
  checks without claiming human-audible or iPhone device acceptance.
- **Social transports.** Telegram and Weixin tests exercise actual transport
  implementations against controlled protocol endpoints. No bot was created,
  QR account authorized, social message sent or provider settings changed.
  WeChat account eligibility/reply windows are real-account acceptance gates.
- **Retrieval.** Real Gemma embeddings return finite 768-dimensional vectors;
  lexical and hybrid retrieval pass on long-record fixtures and live samples.
  Observed timings are samples, not capacity or constant-latency guarantees.
- **Recovery.** Deliberate core SIGTERM and dedicated Herdr service restart
  recovered a healthy core and the same ready/idle interactive Pi session
  with application work idle. No host reboot or literal powered-off Mac test
  was performed, so reboot recovery remains unverified; in-flight work replay
  is not established by idle recovery.
- **iOS.** The native app builds unsigned and with Xcode local signing for
  the installed simulator SDK; Keychain and connection screens pass with the
  local signing path. Full native device/UI/distribution acceptance remains
  an open boundary. No runtime is downloaded and no simulator device is
  created.

Accepted samples are evidence of those exact runs; general multilingual
quality, production resource load and long-term retention remain separate
unverified boundaries. No CI, Git commit or push substitutes for direct
verification.
