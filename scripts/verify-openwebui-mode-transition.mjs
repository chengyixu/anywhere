import { chromium } from 'playwright-core';
import { writeFile } from 'node:fs/promises';
import { seedOpenWebUIQA } from './openwebui-qa-session.mjs';
const origin = 'https://openwebui.example.com';
const state = new URL('../../../state/openwebui-deploy/', import.meta.url);
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
await seedOpenWebUIQA(context, new URL('session.json', state), origin);
await context.addInitScript(() => {
  window.__transition = { captures: 0, finishes: 0, requests: 0, speech: [] };
  const speak = speechSynthesis.speak.bind(speechSynthesis);
  speechSynthesis.speak = utterance => {
    const value = { text: utterance.text, started: false, ended: false, error: null };
    window.__transition.speech.push(value);
    utterance.addEventListener('start', () => { value.started = true; });
    utterance.addEventListener('end', () => { value.ended = true; });
    utterance.addEventListener('error', e => { value.error = e.error; });
    return speak(utterance);
  };
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function(event) {
    if (event.type === 'chat:finish') window.__transition.finishes++;
    return dispatch.call(this, event);
  };
  navigator.mediaDevices.getUserMedia = async () => {
    window.__transition.captures++;
    const audio = new AudioContext();
    window.__transitionInput = audio.createMediaStreamDestination();
    return window.__transitionInput.stream;
  };
});
const page = await context.newPage();
const report = { syntheticInput: true };
let requests = 0;
page.on('request', r => { if (r.url().endsWith('/api/chat/completions')) requests++; });
try {
  await page.goto(origin + '/c/9748b84f-58b4-4584-94aa-6092eceba512', { waitUntil: 'domcontentloaded' });
  await page.locator('#chat-input').waitFor();
  await page.getByRole('radio', { name: 'Phone call', exact: true }).first().check();
  await page.getByRole('button', { name: /Start listening/ }).first().click();
  await page.getByRole('button', { name: /Stop listening/ }).first().waitFor();
  const captures = await page.evaluate(() => window.__transition.captures);
  await page.locator('#chat-input').fill('Reply with exactly: This pending reply must remain text only.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const acceptedBy = Date.now() + 10000;
  while (requests === 0 && Date.now() < acceptedBy) await new Promise(r => setTimeout(r, 100));
  if (!requests) throw new Error('No native completion request');
  await page.getByRole('radio', { name: 'I speak → text', exact: true }).first().check();
  await page.waitForFunction(() => window.__transition.finishes >= 1, undefined, { timeout: 160000 });
  report.pendingCallReplySilenced = await page.evaluate(() => window.__transition.speech.length === 0);
  report.capturePreserved = await page.evaluate(n => window.__transition.captures === n && !!document.querySelector('[aria-label^="Stop listening"]'), captures);
  await page.getByRole('radio', { name: 'Phone call', exact: true }).first().check();
  report.oldReplyNotReplayed = await page.evaluate(() => window.__transition.speech.length === 0);
  await page.locator('#chat-input').fill('Reply with exactly: The next reply speaks again.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.waitForFunction(() => window.__transition.speech.some(x => x.started && x.ended && !x.error), undefined, { timeout: 160000 });
  report.futureReplySpoken = true;
  report.speech = await page.evaluate(() => window.__transition.speech);
  if (!report.pendingCallReplySilenced || !report.capturePreserved || !report.oldReplyNotReplayed) throw new Error('Native mode transition invariant failed');
  await page.getByRole('button', { name: /Stop listening/ }).first().click();
} catch (e) { report.failure = e.message; process.exitCode = 1; }
finally { await browser.close(); await writeFile(new URL('voice-mode-transition-report.json', state), JSON.stringify(report, null, 2), { mode: 0o600 }); console.log(JSON.stringify(report)); }
