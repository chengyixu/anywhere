"""Pinned native voice UI seams. Behavioral coverage lives in voice-modes.test.ts."""
import os
import hashlib
import json
from pathlib import Path
import unittest

HERE = Path(__file__).resolve().parent
SOURCE = Path(os.environ['OPENWEBUI_SOURCE']) if os.environ.get('OPENWEBUI_SOURCE') else None

class ReviewedPatchContract(unittest.TestCase):
    def test_patch_integrity_and_upstream_pin(self):
        manifest = json.loads((HERE / 'manifest.json').read_text())
        patch = (HERE / 'voice-modes.patch').read_bytes()
        self.assertEqual(manifest['upstream_version'], '0.12.4')
        self.assertEqual(manifest['upstream_commit'], '33c1978d5bad52a31df75ea55143025dfad18d16')
        self.assertEqual(hashlib.sha256(patch).hexdigest(), manifest['patch_sha256'])
        self.assertEqual(len(manifest['files']), 7)
        self.assertEqual(patch.count(b'diff --git '), 7)

@unittest.skipUnless(SOURCE, 'OPENWEBUI_SOURCE is required for the explicit native-source gate')
class NativeVoiceContract(unittest.TestCase):
    maxDiff = 1200
    def test_composer_and_overlay_share_always_visible_selector(self):
        composer = (SOURCE / 'src/lib/components/chat/MessageInput.svelte').read_text()
        overlay = (SOURCE / 'src/lib/components/chat/MessageInput/CallOverlay.svelte').read_text()
        self.assertIn('<VoiceModeSelector', composer, 'composer has no explicit output selector')
        self.assertIn('<VoiceModeSelector', overlay, 'active overlay must expose the same selector')
        self.assertLess(composer.index('<VoiceModeSelector'), composer.index('<form'))

    def test_native_capture_and_transcription_are_reused(self):
        overlay = (SOURCE / 'src/lib/components/chat/MessageInput/CallOverlay.svelte').read_text()
        self.assertEqual(overlay.count('new MediaRecorder('), 1)
        self.assertEqual(overlay.count('await transcribeAudio('), 1)
        self.assertIn('stopAllAudio($voiceMode === \'call\')', overlay)

    def test_global_automatic_read_aloud_is_removed(self):
        chat = (SOURCE / 'src/lib/components/chat/Chat.svelte').read_text()
        self.assertNotIn('$settings.responseAutoPlayback &&', chat)
        self.assertIn("$voiceMode !== 'call'", chat)
        self.assertIn("($showCallOverlay && $voiceMode === 'text')", chat)

    def test_phone_listening_in_text_mode_keeps_the_chat_visible(self):
        controls = (SOURCE / 'src/lib/components/chat/ChatControls.svelte').read_text()
        mobile = controls[controls.index('{#if !largeScreen}'):controls.index('<ResizableSidePanel')]
        drawer = mobile[mobile.index('<Drawer'):mobile.index('</Drawer>')]
        self.assertNotIn('<CallPanel', drawer, 'a modal drawer covers the whole phone screen')
        self.assertEqual(mobile.count('<CallPanel'), 1, 'one instance keeps capture running across mode switches')
        self.assertLess(mobile.index('<CallPanel'), mobile.index('<MobileSwipePanel'))
        self.assertIn("$: listeningDock = $voiceMode === 'text'", controls)
        self.assertRegex(mobile, r'max-h-\[\d+dvh\]', 'the text-mode dock must have a bounded height')
        self.assertIn('compact={listeningDock}', mobile)

    def test_compact_overlay_hides_only_the_large_avatar_region(self):
        panel = (SOURCE / 'src/lib/components/chat/MessageInput/CallPanel.svelte').read_text()
        overlay = (SOURCE / 'src/lib/components/chat/MessageInput/CallOverlay.svelte').read_text()
        self.assertIn('export let compact = false;', panel)
        self.assertIn('export let compact = false;', overlay)
        self.assertIn('{compact}', panel)
        self.assertEqual(overlay.count('new MediaRecorder('), 1)
        self.assertIn('class:hidden={compact}', overlay, 'the video element must stay mounted')

if __name__ == '__main__':
    unittest.main()
