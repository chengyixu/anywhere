# Native voice modes for Open WebUI 0.12.4

This reviewed source patch adds an explicit `Phone call` / `I speak → text` output selector beside the composer and inside the active native call overlay. The default is text. Both modes reuse Open WebUI's existing CallOverlay microphone, silence detection, transcription API and normal chat submission. Phone call reuses native browser/server/Kokoro speech; browser speech selects an installed voice and `lang` matching CJK reply text, because the default English voice is silent for it. Selecting a mode never starts capture; a separate, labeled Start listening / Stop listening control owns capture. A pending microphone permission request can be canceled; late-granted tracks are stopped. Optional one-shot dictation retains its native insertion behavior and has a distinct label.

During text listening, additional transcriptions are serialized in capture order and use the existing chat queue even when the user disabled its normal preference. Speech detection does not interrupt the running text response. Switching output modes leaves capture active, stops current playback, invalidates pending audio and clears speech queues/caches. Returning to Phone call voices only responses that begin afterward. Automatic response read-aloud outside listening is suppressed; explicit manual Read aloud remains native.

## Pin and ownership

- Upstream: `open-webui/open-webui`, release `v0.12.4`.
- Commit: `33c1978d5bad52a31df75ea55143025dfad18d16` (verified from the original archive's PAX comment).
- Original source tar SHA-256: `8e96883f640f9a072191344a87e67eff4ea5de9e8fd12c9befe28584c2c98e12`.
- Patch SHA-256: `9959aba307501a145c3953d2791f55b7a90f461fcc0d9ad707932a882c8f3107`.
- `manifest.json` records every pristine/patched source checksum.

Only five source files change: `src/lib/stores/voiceMode.ts`, `src/lib/components/chat/Chat.svelte`, `src/lib/components/chat/MessageInput.svelte`, `src/lib/components/chat/MessageInput/CallOverlay.svelte`, and `src/lib/components/chat/MessageInput/VoiceModeSelector.svelte`. No dependency, lockfile, recorder, STT route, provider, backend, login or account configuration changes are part of this patch. Mode is session-local and resets to text on reload; it is not persisted.

The supported integration uses Open WebUI's native current-model call path (`audio.realtime.enabled=false`). The separate upstream realtime bridge is unchanged. Live configuration was confirmed by the delivery owner. Keep that boundary explicit when upgrading; do not silently route the selector to a realtime provider.

## Direct local verification

From the Anywhere repository root, with the pinned source's locked dependencies already installed and Node 18–22 available:

```bash
NODE_BIN=/opt/homebrew/opt/node@22/bin/node bash integrations/openwebui/voice-ui/verify.sh \
  artifacts/openwebui/source-download-20261029/open-webui-open-webui-33c1978 \
  artifacts/openwebui/source-download-20261029/upstream.tar.gz
```

The verifier checks deterministic patch/source/archive agreement, Python seam and integrity contracts, and nine focused Vitest tests using the pinned native Svelte/Vitest dependencies. It installs nothing and does not invoke a full build. Initial RED: all three Python source seams failed, and Vitest reported the missing native mode store/selector. GREEN: eight Vitest tests passed, including real store subscriptions, synchronous pending-audio invalidation, future-response eligibility, delayed microphone-grant cancellation, and compilation of the three edited Svelte integrations plus the accessible selector. Python source seams pass as well. Compilation and narrow contracts do not claim browser ASR, audible output or production acceptance; the delivery owner separately builds and verifies those journeys.

For a lightweight archive-independent integrity check:

```bash
python3 -I integrations/openwebui/voice-ui/test_voice_modes.py
```

Without `OPENWEBUI_SOURCE`, that command explicitly skips the three native-source seam tests and checks only the canonical patch pin/checksum. It is not the full verification gate.

## Reproduce and apply

`patch.py` reads the pristine archive directly with Python stdlib, validates its exact checksum/commit, and generates a unified Git patch with explicit new-file headers. It never shells out to `diff`, ignores no errors and never uses a dirty checkout as its baseline.

```bash
python3 -I integrations/openwebui/voice-ui/patch.py \
  --source "$OPENWEBUI_SOURCE" --archive "$OPENWEBUI_ARCHIVE" --check
```

To apply, begin with a fresh extraction of the pinned archive and run `git apply --check` followed by `git apply` on `voice-modes.patch`. The patch is not intended for arbitrary newer releases or already-patched source. Build and deployment are separate delivery steps; preserve the installed native backend, assets, SSO and Anywhere Function semantics.
