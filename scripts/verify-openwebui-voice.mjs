import { chromium } from 'playwright-core';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const state = fileURLToPath(new URL('../../../state/openwebui-deploy/', import.meta.url));
const origin = 'https://openwebui.example.com';
import { seedOpenWebUIQA } from './openwebui-qa-session.mjs';
const evidence = `${root}/artifacts/openwebui`;
const browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${evidence}/voice-acceptance.wav%noloop`, '--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const report = { origin, syntheticAudioOnly: true, realMicrophoneUsed: false, transcript: null, chatPosted: false, callOpened: false, responseComplete: false, errors: [] };
page.on('pageerror', e => report.errors.push(e.message.slice(0, 250)));
page.on('response', async response => {
  try {
    if (response.url().endsWith('/api/v1/audio/transcriptions') && response.status() === 200) report.transcript = (await response.json()).text;
  } catch {}
});
page.on('request', request => { if (request.url().endsWith('/api/chat/completions') && request.method() === 'POST') report.chatPosted = true; });
try {
  await seedOpenWebUIQA(context, `${state}/session.json`, origin);
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('#chat-input').waitFor();
  const dismiss = page.getByRole('button', { name: "Okay, Let's Go!", exact: true });
  if (await dismiss.isVisible({ timeout: 1000 }).catch(() => false)) await dismiss.click();
  await page.locator('#chat-input').waitFor();
  const model = page.getByRole('button', { name: /^Selected model:/ });
  if (!(await model.getAttribute('aria-label')).includes('Discuss')) {
    await model.click(); await page.getByRole('button', { name: 'Anywhere / Discuss', exact: true }).last().click();
  }
  // The pinned release closes ChatControls when chatId is absent; start from an owned saved chat.
  await page.goto(`${origin}/c/0032dae6-cbf2-4888-a778-1a4ce5bbf47f`, { waitUntil: 'domcontentloaded' });
  await page.locator('#chat-input').waitFor();
  await page.getByRole('button', { name: 'Voice mode', exact: true }).click();
  await page.waitForFunction(() => document.body.innerText.includes('Listening') || [...document.querySelectorAll('button')].some(b => /end call|hang up|mute/i.test(b.getAttribute('aria-label') || '')), undefined, { timeout: 20000 });
  report.callOpened = true;
  await page.waitForFunction(() => document.body.innerText.includes('Response complete') || document.body.innerText.includes('Anywhere: completed'), undefined, { timeout: 160000 });
  report.responseComplete = true;
  report.chatURL = page.url();
  await page.screenshot({ path: `${evidence}/synthetic-voice-call.png` });
  report.visibleTail = (await page.locator('body').innerText()).slice(-2200);
} catch (error) {
  report.failure = error.message.slice(0, 1000);
  report.chatURL = page.url();
  report.visibleTail = (await page.locator('body').innerText().catch(() => '')).slice(-2200);
  await page.screenshot({ path: `${evidence}/synthetic-voice-call-failure.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  // Closing only this isolated QA browser releases synthetic media and its call.
  await browser.close();
  await writeFile(`${state}/voice-browser-report.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
