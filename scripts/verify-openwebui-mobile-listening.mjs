// Browser acceptance for the phone layout of "I speak → text": while listening, the chat stays visible.
// Synthetic microphone only; set OPENWEBUI_QA_ORIGIN to test a local preview and OPENWEBUI_QA_SESSION to a protected session file.
import { chromium } from 'playwright-core';
import { seedOpenWebUIQA } from './openwebui-qa-session.mjs';
const sessionOrigin = 'https://openwebui.example.com';
const origin = process.env.OPENWEBUI_QA_ORIGIN || sessionOrigin;
const session = process.env.OPENWEBUI_QA_SESSION || new URL('../../../state/openwebui-deploy/session.json', import.meta.url).pathname;
const shot = process.env.OPENWEBUI_QA_SHOT || '/tmp/openwebui-mobile-listening';
const viewport = { width: 390, height: 844 };
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
await seedOpenWebUIQA(context, session, sessionOrigin);
if (origin !== sessionOrigin) {
  const { token } = await import('node:fs').then(fs => JSON.parse(fs.readFileSync(session, 'utf8')));
  await context.addInitScript(({ expected, token }) => { if (location.origin === expected) localStorage.setItem('token', token); }, { expected: origin, token });
}
await context.addInitScript(() => {
  window.__captures = 0;
  navigator.mediaDevices.getUserMedia = async () => {
    window.__captures++;
    return new AudioContext().createMediaStreamDestination().stream;
  };
});
const page = await context.newPage();
const report = { viewport, steps: [], errors: [] };
page.on('pageerror', e => report.errors.push(e.message));
const stop = () => page.getByRole('button', { name: /Stop listening/ }).last();
const mode = label => page.getByRole('radio', { name: label, exact: true });
// What the viewer sees at fixed points: the dock must not own the top of the screen.
const layout = () => page.evaluate(() => {
  // The composer has its own Stop listening button; the panel's is the one inside a fixed layer.
  const fixedAncestor = el => { while (el && getComputedStyle(el).position !== 'fixed') el = el.parentElement; return el; };
  const buttons = [...document.querySelectorAll('button')].filter(b => /Stop listening/.test(b.getAttribute('aria-label') || b.textContent));
  const panel = buttons.map(fixedAncestor).find(Boolean);
  const box = panel?.getBoundingClientRect();
  const top = document.elementFromPoint(innerWidth / 2, 80);
  return {
    panelTop: box && Math.round(box.top), panelHeight: box && Math.round(box.height), innerHeight,
    chatReachableAtTop: !!top?.closest('#chat-container') && !panel?.contains(top),
    bodyScrollLocked: getComputedStyle(document.body).overflow === 'hidden',
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
    captures: window.__captures,
    controlsDrawerOpen: [...document.querySelectorAll('.modal')].some(m => /Advanced Params|Valves/.test(m.textContent)),
  };
});
const fail = (message, data) => { throw new Error(`${message}: ${JSON.stringify(data)}`); };
try {
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('#chat-input').waitFor();
  await mode('I speak → text').first().check();
  await page.getByRole('button', { name: /Start listening/ }).first().click();
  await stop().waitFor();
  await page.waitForFunction(() => window.__captures >= 1);
  await page.waitForTimeout(500);
  const text = await layout();
  if (!Number.isFinite(text.panelHeight)) fail('The listening panel was not found in a fixed layer', text);
  report.steps.push({ mode: 'text', ...text });
  await page.screenshot({ path: `${shot}-text.png` });
  if (!text.chatReachableAtTop) fail('The chat is not visible above the listening panel', text);
  if (text.panelHeight > text.innerHeight * 0.6) fail('The listening panel fills most of the phone screen', text);
  if (text.bodyScrollLocked) fail('The page is scroll-locked while listening in text mode', text);
  if (text.horizontalOverflow) fail('Horizontal overflow in text mode', text);
  if (text.controlsDrawerOpen) fail('The Controls drawer is open while listening', text);

  // Switching output mode is output-only: the same capture keeps running, no new microphone request.
  await mode('Phone call').last().check();
  await page.waitForTimeout(400);
  const call = await layout();
  report.steps.push({ mode: 'call', ...call });
  await page.screenshot({ path: `${shot}-call.png` });
  if (call.captures !== text.captures) fail('Switching to Phone call restarted capture', { text, call });
  if (call.panelHeight < call.innerHeight - 1 || call.chatReachableAtTop) fail('Phone call is no longer full screen', call);
  await mode('I speak → text').last().check();
  await page.waitForTimeout(400);
  const back = await layout();
  report.steps.push({ mode: 'text-again', ...back });
  if (back.captures !== text.captures) fail('Switching back to text restarted capture', { text, back });
  if (!back.chatReachableAtTop || back.panelHeight > back.innerHeight * 0.6) fail('Text mode did not return to the dock', back);

  await stop().click();
  await page.waitForTimeout(400);
  const after = await layout();
  report.closed = !(await page.evaluate(() => document.body.textContent.includes('Stop listening'))) && !after.controlsDrawerOpen && !after.bodyScrollLocked;
  if (!report.closed) fail('Stop listening left a panel or the Controls drawer open', after);
  report.ok = true;
} catch (e) { report.failure = e.message; process.exitCode = 1; }
finally {
  await page.screenshot({ path: `${shot}-final.png` }).catch(() => {});
  await browser.close();
  console.log(JSON.stringify(report, null, 2));
}
