import { chromium } from 'playwright-core';
import { readFile, writeFile } from 'node:fs/promises';
import { seedOpenWebUIQA } from './openwebui-qa-session.mjs';
const origin = process.env.OPENWEBUI_QA_ORIGIN || 'https://openwebui.example.com';
const sessionOrigin = 'https://openwebui.example.com';
const state = new URL('../../../state/openwebui-deploy/', import.meta.url);
const evidence = new URL('../artifacts/openwebui/', import.meta.url);
const wav = await readFile(new URL('mode-switch-asr.wav', evidence));
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
await seedOpenWebUIQA(context, new URL('session.json', state), sessionOrigin);
if (origin !== sessionOrigin) {
  const s = JSON.parse(await readFile(new URL('session.json', state), 'utf8'));
  await context.addInitScript(({ expected, token }) => { if (location.origin === expected) localStorage.setItem('token', token); }, { expected: origin, token: s.token });
}
await context.addInitScript(() => {
  window.__modeProbe = { utterances: [], audio: [], captures: 0, recordersStarted: 0, finishes: 0 };
  const startRecorder = MediaRecorder.prototype.start;
  MediaRecorder.prototype.start = function(...args) { window.__modeProbe.recordersStarted++; return startRecorder.apply(this, args); };
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function(event) { if (event.type === 'chat:finish') window.__modeProbe.finishes++; return dispatch.call(this, event); };
  const speak = speechSynthesis.speak.bind(speechSynthesis);
  speechSynthesis.speak = utterance => {
    const value = { text: utterance.text, started: false, ended: false, error: null, startedAt: 0, endedAt: 0 };
    window.__modeProbe.utterances.push(value);
    utterance.addEventListener('start', () => { value.started = true; value.startedAt = performance.now(); });
    utterance.addEventListener('end', () => { value.ended = true; value.endedAt = performance.now(); });
    utterance.addEventListener('error', e => { value.error = e.error; });
    return speak(utterance);
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function(...args) {
    const value = { source: this.src.startsWith('blob:') ? 'blob' : 'other', ended: false, error: null, startedAt: performance.now(), endedAt: 0, duration: 0 };
    window.__modeProbe.audio.push(value);
    this.addEventListener('ended', () => { value.ended = true; value.endedAt = performance.now(); value.duration = this.duration; }, { once: true });
    this.addEventListener('error', () => { value.error = 'media-error'; }, { once: true });
    return play.apply(this, args);
  };
  // The original ASR receives recorded audio from this synthetic input; output TTS is untouched.
  navigator.mediaDevices.getUserMedia = async () => {
    window.__modeProbe.captures++;
    const context = new AudioContext();
    const destination = context.createMediaStreamDestination();
    window.__modeInput = { context, destination };
    return destination.stream;
  };
  window.__feedModeAudio = async encoded => {
    const { context, destination } = window.__modeInput;
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    await context.resume();
    const buffer = await context.decodeAudioData(bytes.buffer);
    const source = context.createBufferSource(); source.buffer = buffer; source.connect(destination); source.start();
    return buffer.duration;
  };
});
const page = await context.newPage();
const report = { syntheticInputOnly: true, realMicrophoneUsed: false, modes: [], errors: [] };
let transcriptions = 0, completions = 0, serverSpeech = 0;
page.on('pageerror', e => report.errors.push(e.message));
page.on('response', async r => { if (r.url().endsWith('/api/v1/audio/transcriptions') && r.ok()) transcriptions++; });
page.on('response', r => { if (r.url().endsWith('/api/v1/audio/speech') && r.ok() && (r.headers()['content-type'] || '').startsWith('audio/')) serverSpeech++; });
page.on('request', r => { if (r.url().endsWith('/api/chat/completions')) completions++; });
try {
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('#chat-input').waitFor();
  await page.getByRole('radio', { name: 'I speak → text', exact: true }).first().waitFor();
  report.selectorVisible = true;
  report.ttsEngine = await page.evaluate(async () => (await (await fetch('/api/config', { headers: { Authorization: 'Bearer ' + localStorage.token } })).json()).audio.tts.engine);
  report.defaultText = await page.getByRole('radio', { name: 'I speak → text', exact: true }).first().isChecked();
  if (!report.defaultText) throw new Error('Fresh viewer must default to text-only replies');
  // First prove both actual ASR routes, using the native recorder and transcription endpoint.
  for (const mode of ['text', 'call']) {
    const label = mode === 'text' ? 'I speak → text' : 'Phone call';
    await page.getByRole('radio', { name: label, exact: true }).first().check();
    const start = page.getByRole('button', { name: /Start listening/ }).first();
    if (await start.isVisible().catch(() => false)) await start.click();
    await page.getByRole('button', { name: /Stop listening|End call/ }).first().waitFor();
    // Native VAD starts the recorder only after sound; waiting for recorder.start here deadlocks the test.
    await page.waitForFunction(() => window.__modeProbe.captures >= 2 && window.__modeInput, undefined, { timeout: 10000 });
    const before = { transcriptions, completions, finishes: await page.evaluate(() => window.__modeProbe.finishes) };
    const priorSpeech = await page.evaluate(() => window.__modeProbe.utterances.length);
    const priorAudio = await page.evaluate(() => window.__modeProbe.audio.length), priorServerSpeech = serverSpeech;
    await page.evaluate(encoded => window.__feedModeAudio(encoded), wav.toString('base64'));
    const acceptedBy = Date.now() + 25000;
    while ((transcriptions <= before.transcriptions || completions <= before.completions) && Date.now() < acceptedBy) await new Promise(r => setTimeout(r, 200));
    if (transcriptions <= before.transcriptions || completions <= before.completions) throw new Error('Native recording did not reach ASR and chat');
    await page.waitForFunction(n => window.__modeProbe.finishes > n, before.finishes, { timeout: 160000 });
    const server = report.ttsEngine !== '';
    if (mode === 'call') {
      if (server) {
        await page.waitForFunction(n => window.__modeProbe.audio.length > n, priorAudio, { timeout: 30000 });
        await page.waitForFunction(n => window.__modeProbe.audio.slice(n).every(x => x.ended || x.error), priorAudio, { timeout: 60000 }).catch(() => {});
      } else {
        await page.waitForFunction(n => window.__modeProbe.utterances.length > n, priorSpeech, { timeout: 10000 });
        await page.waitForFunction(n => window.__modeProbe.utterances.slice(n).every(x => x.ended || x.error), priorSpeech, { timeout: 10000 }).catch(() => {});
      }
    }
    const speech = await page.evaluate(n => window.__modeProbe.utterances.slice(n), priorSpeech);
    const audio = await page.evaluate(n => window.__modeProbe.audio.slice(n), priorAudio);
    report.modes.push({ mode, asr: transcriptions > before.transcriptions, chat: completions > before.completions, speech, audio, serverSpeechResponses: serverSpeech - priorServerSpeech });
    if (mode === 'text' && (speech.length || audio.length || serverSpeech > priorServerSpeech)) throw new Error('Text-only mode dispatched speech');
    if (mode === 'call' && server && !(serverSpeech > priorServerSpeech && audio.some(x => x.source === 'blob' && x.ended && !x.error && x.endedAt - x.startedAt >= 400))) throw new Error('Phone call did not complete audible server speech playback');
    if (mode === 'call' && server && speech.length) throw new Error('Phone call used browser speech although server speech is configured');
    if (mode === 'call' && !server && !speech.some(x => x.started && x.ended && !x.error && x.endedAt - x.startedAt >= 400)) throw new Error('Phone call did not complete audible browser speech playback');
    await page.getByRole('button', { name: /Stop listening|End call/ }).first().click();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('radio', { name: 'I speak → text', exact: true }).first().waitFor();
  report.mobileSelectorVisible = true;
  report.noHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  await page.screenshot({ path: new URL('voice-modes-mobile.png', evidence).pathname });
} catch (e) { report.failure = e.message; process.exitCode = 1; }
finally {
  report.transcriptions = transcriptions; report.completions = completions;
  report.chatURL = page.url();
  await page.screenshot({ path: new URL('voice-modes-qa.png', evidence).pathname }).catch(() => {});
  await browser.close();
  await writeFile(new URL('voice-modes-browser-report.json', state), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
