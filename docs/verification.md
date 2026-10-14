# Verification boundaries

The committed source gate runs guards, generated contract validation, TypeScript checks, all unit/adapter tests, an isolated PostgreSQL integration suite, production builds, web API tests, Python generation tests and Swift package tests. Browser tests use installed Chromium; iOS builds use installed Xcode/SDKs only. No CI/provider status service is required.

The combined source gate with attachments passed 107 unit/adapter tests, 29 fresh-database integration tests, 12 web API tests, 5 Python generator tests and 43 Swift tests. Browser verification passed 18 flows including file selection/upload/recovery. Final task evidence records exact commands and counts. Tests assert source evidence and client behavior, not just row counts or process exit.

A clean staged-source snapshot installed dependencies offline from package-lock and passed the same direct source gate. It excluded the working checkout's node_modules, compiled output and state. That establishes local clean-source reproducibility, not a claim of foreign-machine/cloud deployment.

The native app builds for the installed simulator SDK. The unsigned binary initially returned Keychain -34018; Xcode's local signing path launched the native connection screen without that error. UI automation failed in the installed simulator's DTServiceHub/lockdown connection, so no full native UI test pass is claimed. No runtime was downloaded and no simulator device created.

Actual cloud Magpie settings/storage were not read because automatic approval review denied that production inspection. Existing-key materialization into local config was separately denied. Core therefore runs without live inference/archive credentials; Pi request and tool behavior are verified through its actual SDK against controlled upstream servers. That distinction must remain visible in status/UI.

Gemma adapter contract is tested, but weights were absent and model-host network requests failed; proxy retrieval was denied. No substitute model was silently selected. Real multilingual quality and server resources remain unverified.

Telegram and Weixin tests exercise actual transport implementations against controlled protocol endpoints. No bot was created, QR account authorized, social message sent or provider settings changed. WeChat account eligibility/reply windows are real-account acceptance gates. Full terminal rendering is a separate capability from registered prompt dispatch.
