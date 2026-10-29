# Native voice UI sector

Owns the five-file native Open WebUI v0.12.4 source patch, exact upstream/patched checksums, reproducible patch generator and focused mode contracts. Read README.md for the source pin, supported native current-model path and local commands. Source artifacts are generated delivery inputs; voice-modes.patch and manifest.json are the canonical reviewed representation.

Maintain one shared typed call/text mode with text as default. Selector changes are output-only and never request capture. Keep the selector accessible in both composer and active overlay, even while generating or dictating; start/stop listening stays explicit. Reuse native recording, ASR, normal chat queue and browser/server/Kokoro TTS. No new provider, STT route or recorder. Do not change native authentication, Anywhere known-outcome/cancellation semantics, dependency manifests or lockfiles.

Every output-mode transition invalidates current and pending audio without stopping capture or the text response. Text mode never marks the assistant speaking, normal automatic read-aloud stays suppressed, and switching back voices only future assistant responses. Preserve message/generation checks across awaits. Dispose late-granted microphone tracks after cancellation/navigation and clear playback resources on shutdown.

Before modifying behavior, add a focused failing test. Run verify.sh against the exact source/archive, then generate the canonical patch with patch.py and inspect it. Never mask generator/apply failures. No CI. Browser/build/deployment acceptance is the delivery owner's separate direct verification; do not claim those from static seams or a compiled component.
