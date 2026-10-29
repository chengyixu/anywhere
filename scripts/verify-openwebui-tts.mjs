import { chromium } from 'playwright-core';
import { writeFile } from 'node:fs/promises';
import { seedOpenWebUIQA } from './openwebui-qa-session.mjs';
const state = new URL('../../../state/openwebui-deploy/', import.meta.url);
const origin = 'https://openwebui.example.com';
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
const report = { syntheticCapture: true, realMicrophoneUsed: false, calls: [], errors: [], requests: [], responses: [] };
await seedOpenWebUIQA(context, new URL('session.json', state), origin);
await context.addInitScript(() => {
  window.__ttsProbe = { speak: [], events: [], captures: 0, audioErrors: [], played: [] };
  const speak = speechSynthesis.speak.bind(speechSynthesis);
  speechSynthesis.speak = utterance => {
    const value = { text: utterance.text, voice: utterance.voice?.name, lang: utterance.lang, started: false, ended: false, error: null };
    window.__ttsProbe.speak.push(value);
    utterance.addEventListener('start', () => { value.started = true; });
    utterance.addEventListener('end', () => { value.ended = true; });
    utterance.addEventListener('error', e => { value.error = e.error; });
    return speak(utterance);
  };
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function(event) {
    if (event.type === 'chat' || /chat:(start|finish)|audio/.test(event.type)) window.__ttsProbe.events.push({ type: event.type, detail: event.detail });
    return dispatch.call(this, event);
  };
  // QA-only synthetic source bypasses this machine's stalled native microphone.
  // It does not replace ASR, response delivery, or the application's TTS branch.
  navigator.mediaDevices.getUserMedia = async () => {
    window.__ttsProbe.captures++;
    const audio = new AudioContext();
    const destination = audio.createMediaStreamDestination();
    window.__ttsAudio = audio;
    return destination.stream;
  };
});
const page = await context.newPage();
page.on('pageerror', e => report.errors.push(e.message));
page.on('request', request => {
  if (request.url().endsWith('/api/chat/completions')) {
    const data = request.postDataJSON();
    report.requests.push({ stream: data.stream, voice: data.features?.voice, chat: data.chat_id, model: data.model });
  }
});
page.on('response', async response => {
  if (response.url().endsWith('/api/chat/completions')) report.responses.push({ status: response.status(), contentType: response.headers()['content-type'] });
});
try {
  await page.goto(origin + '/c/0032dae6-cbf2-4888-a778-1a4ce5bbf47f', { waitUntil: 'domcontentloaded' });
  await page.locator('#chat-input').waitFor();
  await page.getByRole('button', { name: 'Voice mode', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#controls-container')?.innerText.includes('Listening') || [...document.querySelectorAll('button')].some(x => /end call|hang up|mute/i.test(x.getAttribute('aria-label') || '')), undefined, { timeout: 20000 });
  report.callOpened = true;
  report.callText = (await page.locator('#controls-container').innerText().catch(() => '')).slice(-1000);
  await page.locator('#chat-input').fill('For voice playback acceptance, reply with exactly: Voice playback is ready.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  // The prompt itself contains the expected words, so only a speech event proves reply playback.
  await page.waitForFunction(() => window.__ttsProbe.speak.some(x => x.text.includes('Voice playback is ready.')), undefined, { timeout: 160000 });
  await page.waitForFunction(() => window.__ttsProbe.speak.some(x => x.ended || x.error), undefined, { timeout: 10000 }).catch(() => {});
  report.probe = await page.evaluate(() => ({...window.__ttsProbe, synthesis: {voices: speechSynthesis.getVoices().length, speaking: speechSynthesis.speaking, pending: speechSynthesis.pending, paused: speechSynthesis.paused}}));
  report.visibleTail = (await page.locator('body').innerText()).slice(-1800);
  report.spokenReplyDispatched = report.probe.speak.some(x => x.text.includes('Voice playback is ready.'));
  if (!report.spokenReplyDispatched) throw new Error('Call reply did not reach speechSynthesis.speak');
} catch (e) {
  report.failure = e.message;
  report.probe = await page.evaluate(() => window.__ttsProbe).catch(() => null);
  report.visibleTail = (await page.locator('body').innerText().catch(() => '')).slice(-1800);
  process.exitCode = 1;
} finally {
  await page.screenshot({ path: new URL('../artifacts/openwebui/tts-probe.png', import.meta.url).pathname }).catch(() => {});
  await browser.close();
  await writeFile(new URL('tts-probe-report.json', state), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
