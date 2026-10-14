# Verification boundaries

The committed source gate runs guards, generated contract validation, TypeScript checks, all unit/adapter tests, an isolated PostgreSQL integration suite, production builds, web API tests, Python generation tests and Swift package tests. Browser tests use installed Chromium; iOS builds use installed Xcode/SDKs only. No CI/provider status service is required.

The combined source gate with attachments passed 107 unit/adapter tests, 29 fresh-database integration tests, 12 web API tests, 5 Python generator tests and 43 Swift tests. Browser verification passed 18 flows including file selection/upload/recovery. Final task evidence records exact commands and counts. Tests assert source evidence and client behavior, not just row counts or process exit.

A clean staged-source snapshot installed dependencies offline from package-lock and passed the same direct source gate. It excluded the working checkout's node_modules, compiled output and state. That establishes local clean-source reproducibility, not a claim of foreign-machine/cloud deployment.

The native app builds for the installed simulator SDK. The unsigned binary initially returned Keychain -34018; Xcode's local signing path launched the native connection screen without that error. UI automation failed in the installed simulator's DTServiceHub/lockdown connection, so no full native UI test pass is claimed. No runtime was downloaded and no simulator device created.

Following explicit approval, the current Magpie client capability was reused in mode0600 local configuration without changing its selected model. Real hosted Pi chat completed through cloud/codex/gpt-6.1-sol. Read-only production inspection confirmed v0.1.1162 and enabled conversation recording; S3 request archive is off. The corrected archive adapter uses native cookie auth or a read-only SSH API path with the admin key remaining remote. A separate scoped client fetched the original live reply from central evidence. No production settings were changed.

Following explicit approval, public pinned Gemma weights were fetched through the existing proxy and verified against SHA256. Real authenticated local inference returns finite 768-dimensional vectors. A bilingual risk-control sample and app semantic recall passed. These are sample acceptance checks; general multilingual quality, production resource load and long-term retention remain unverified. No substitute model or conversational provider was selected.

Telegram and Weixin tests exercise actual transport implementations against controlled protocol endpoints. No bot was created, QR account authorized, social message sent or provider settings changed. WeChat account eligibility/reply windows are real-account acceptance gates. Full terminal rendering is a separate capability from registered prompt dispatch.
