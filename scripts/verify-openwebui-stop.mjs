import { chromium } from 'playwright-core';
import { readFile, writeFile } from 'node:fs/promises';
const state = new URL('../../../state/openwebui-deploy/', import.meta.url);
import { seedOpenWebUIQA } from './openwebui-qa-session.mjs';
const core = JSON.parse(await readFile(new URL('../cloud-client.json', state), 'utf8'));
const origin = 'https://openwebui.example.com';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const report = { stopClicked: false, cancelled: false, noReplay: false };
const api = async path => {
  const r = await fetch(new URL(path, core.baseUrl), { headers: { authorization: `Bearer ${core.token}` }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Core observation HTTP ${r.status}`);
  return r.json();
};
try {
  await seedOpenWebUIQA(page.context(), new URL('session.json', state), origin);
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('#chat-input').waitFor();
  const dismiss = page.getByRole('button', { name: "Okay, Let's Go!", exact: true });
  if (await dismiss.isVisible().catch(() => false)) await dismiss.click();
  await page.goto(origin + '/c/83d347cf-c622-40da-9634-b0f915374c5a', { waitUntil: 'domcontentloaded' });
  const prompt = 'For the authorized Open WebUI Stop acceptance, execute exactly sleep 20, then reply STOP_ACCEPTANCE_FINISHED. Do not write any files or run other commands.';
  await page.locator('#chat-input').fill(prompt);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  let run;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    run = (await api('/api/runs?threadId=f2659e60-d9cd-4fbb-9594-73afb39a6b8f')).find(r => r.input === prompt);
    if (run && ['queued', 'running'].includes(run.state)) break;
    await new Promise(r => setTimeout(r, 800));
  }
  if (!run) throw new Error('Browser request was not admitted');
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await stop.waitFor({ timeout: 10000 }); await stop.click(); report.stopClicked = true;
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    run = await api('/api/runs/' + run.id);
    if (['completed', 'failed', 'cancelled', 'unknown'].includes(run.state)) break;
    await new Promise(r => setTimeout(r, 800));
  }
  report.runId = run.id; report.state = run.state; report.cancelled = run.state === 'cancelled';
  report.noReplay = (await api('/api/runs?threadId=f2659e60-d9cd-4fbb-9594-73afb39a6b8f')).filter(r => r.input === prompt).length === 1;
  if (!report.cancelled || !report.noReplay) throw new Error('Live Stop did not produce one cancelled durable run');
} catch (error) { report.failure = error.message; process.exitCode = 1; }
finally { await browser.close(); await writeFile(new URL('stop-browser-report.json', state), JSON.stringify(report, null, 2), { mode: 0o600 }); console.log(JSON.stringify(report)); }
