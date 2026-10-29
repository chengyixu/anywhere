import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { ResourceSchema, type Resource } from '../../src/contracts/index.js';

function resource(id: string, kind: Resource['kind'], extra: Partial<Resource> = {}): Resource {
  return ResourceSchema.parse({
    id, kind, name: id, ownerId: 'owner', enabled: true, revision: 4,
    createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-14T00:00:00Z',
    config: {}, ...extra,
  });
}
const binding = resource('binding', 'social', {
  name: 'Approved conversation', parentId: 'p', capabilities: ['context.search', 'runs.submit'],
  config: { connectionId: 'connection', senderId: 'sender', chatId: 'chat', topicId: 'topic', topicKind: 'thread', threadId: 't', retained: { delivery: 'private' } },
});
const resources = [
  resource('p', 'project'), resource('q', 'project'), resource('r', 'project'),
  resource('t', 'thread', { parentId: 'p' }), resource('u', 'thread', { parentId: 'q' }), resource('v', 'thread', { parentId: 'r' }),
  resource('mac', 'device'), resource('offline-device', 'device', { enabled: false }),
  resource('connection', 'social', { config: { platform: 'telegram', credentialRef: 'TG_TOKEN' } }),
  binding,
  resource('agent', 'source', { parentId: 'mac', config: { projectId: 'p', nativeTargetId: 'native-agent' }, capabilities: ['runtime.prompt'] }),
  resource('workspace', 'workspace', { parentId: 'p', config: { sourceId: 'agent', nativeTargetId: 'native-workspace' }, capabilities: ['runtime.prompt'] }),
  resource('legacy-workspace', 'workspace', { parentId: 'p', config: { sourceId: 'agent', nativeTargetId: 'legacy-native' } }),
  resource('shell-workspace', 'workspace', { parentId: 'p', config: { sourceId: 'agent', nativeTargetId: 'shell' }, capabilities: ['terminal.observe', 'terminal.input'] }),
  resource('foreign-agent', 'source', { parentId: 'mac', config: { projectId: 'q', nativeTargetId: 'foreign-native' }, capabilities: ['runtime.prompt'] }),
  resource('foreign-workspace', 'workspace', { parentId: 'q', config: { sourceId: 'agent', nativeTargetId: 'foreign-workspace-native' } }),
  resource('mismatched-source', 'workspace', { parentId: 'p', config: { sourceId: 'foreign-agent', nativeTargetId: 'mismatch-native' } }),
  resource('disabled-source', 'source', { enabled: false, config: { projectId: 'p', nativeTargetId: 'disabled-native' }, capabilities: ['runtime.prompt'] }),
  resource('disabled-source-workspace', 'workspace', { parentId: 'p', config: { sourceId: 'disabled-source', nativeTargetId: 'disabled-workspace-native' } }),
  resource('disabled-device-agent', 'source', { parentId: 'offline-device', config: { projectId: 'p', nativeTargetId: 'offline-native' }, capabilities: ['runtime.prompt'] }),
  resource('shell-source', 'source', { config: { projectId: 'p', nativeTargetId: 'shell-source-native' }, capabilities: ['terminal.observe'] }),
  resource('missing-native', 'source', { config: { projectId: 'p' }, capabilities: ['runtime.prompt'] }),
  resource('missing-device-agent', 'source', { parentId: 'missing-device', config: { projectId: 'p', nativeTargetId: 'missing-device-native' }, capabilities: ['runtime.prompt'] }),
  resource('removed-agent', 'source', { config: { projectId: 'p', nativeTargetId: 'removed-native', removed: true }, capabilities: ['runtime.prompt'] }),
];
let server: ViteDevServer;
let browser: Browser;
let origin: string;
before(async () => {
  server = await createServer({
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'silent', server: { port: 0, host: '127.0.0.1' }, plugins: [{
      name: 'social-work-selector-test',
      configureServer(vite) {
        vite.middlewares.use('/social-work-selector-test', (_request, response) => {
          response.setHeader('Content-Type', 'text/html');
          response.end('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/@id/virtual:social-work-selector-test"></script></body></html>');
        });
      },
      resolveId(id) { if (id === 'virtual:social-work-selector-test') return '\0social-work-selector-test'; },
      load(id) {
        if (id === '\0social-work-selector-test') return `
          import {createElement,useState} from 'react';
          import {createRoot} from 'react-dom/client';
          import {Settings} from '/src/pages/Settings.tsx';
          import {AnywhereApi} from '/src/shared/api.ts';
          const api=new AnywhereApi(location.origin,'test-token');
          function Harness(){
            const[items,setItems]=useState(${JSON.stringify(resources)});
            const[projectId,setProjectId]=useState('p');
            return createElement('div',null,
              createElement('label',null,'Selected project',createElement('select',{'aria-label':'Selected project',value:projectId,onChange:event=>setProjectId(event.target.value)},createElement('option',{value:'p'},'p'),createElement('option',{value:'q'},'q'),createElement('option',{value:'r'},'r'))),
              createElement(Settings,{api,principal:{ownerId:'owner',subjectId:'admin',admin:true,projectIds:[]},resources:items,projectId,threadId:projectId==='p'?'t':projectId==='q'?'u':'v',health:null,healthError:'',onSaved:value=>setItems(previous=>[...previous.filter(item=>item.id!==value.id),value]),onRemoved:()=>{}}));
          }
          createRoot(document.getElementById('root')).render(createElement(Harness));`;
      },
    }],
  });
  await server.listen();
  origin = server.resolvedUrls!.local[0]!;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
});
after(async () => { await browser?.close(); await server?.close(); });

async function socials(page: Page) {
  await page.goto(`${origin}social-work-selector-test`);
  await page.getByRole('button', { name: 'Socials', exact: true }).click();
}
async function edit(page: Page) {
  await page.getByRole('button', { name: 'Edit Approved conversation', exact: true }).click();
  return page.getByRole('dialog');
}
async function allowedTargets(page: Page) {
  return page.getByLabel('Native agent target', { exact: true }).locator('option:not(:disabled)').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value).filter(Boolean));
}

test('editing a legacy social binding selects a project native agent and saves full config with revision CAS', async () => {
  const page = await browser.newPage();
  let payload: unknown;
  await page.route('**/api/**', route => {
    const request = route.request();
    assert.equal(new URL(request.url()).pathname, '/api/resources/binding');
    assert.equal(request.method(), 'PATCH');
    assert.equal(request.headers().authorization, 'Bearer test-token');
    payload = request.postDataJSON();
    const body = payload as { patch: Partial<Resource> };
    return route.fulfill({ json: { ...binding, ...body.patch, revision: 5 } });
  });
  try {
    await socials(page);
    const dialog = await edit(page);
    assert.equal(await dialog.getByLabel('Execution mode', { exact: true }).count(), 1);
    assert.equal(await dialog.getByLabel('Execution mode', { exact: true }).inputValue(), 'discuss');
    await dialog.getByLabel('Execution mode', { exact: true }).selectOption('work');
    assert.equal(await dialog.getByRole('button', { name: 'Save social', exact: true }).isDisabled(), false);
    assert.deepEqual(await allowedTargets(page), ['agent', 'workspace', 'legacy-workspace']);
    assert.equal(await dialog.getByLabel('Native agent target', { exact: true }).inputValue(), '');
    assert.equal(await dialog.getByRole('option', { name: 'Hosted Pi (cloud default)', exact: true }).count(), 1);
    await dialog.getByLabel('Native agent target', { exact: true }).selectOption('workspace');
    await dialog.getByRole('button', { name: 'Save social', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(payload, {
      patch: { name: binding.name, enabled: true, parentId: 'p', capabilities: binding.capabilities,
        config: { ...binding.config, execution: { mode: 'work', targetId: 'workspace' } } }, revision: 4,
    });
    const reopened = await edit(page);
    assert.equal(await reopened.getByLabel('Execution mode', { exact: true }).inputValue(), 'work');
    assert.equal(await reopened.getByLabel('Native agent target', { exact: true }).inputValue(), 'workspace');
    await reopened.getByLabel('Execution mode', { exact: true }).selectOption('discuss');
    assert.equal(await reopened.getByLabel('Native agent target', { exact: true }).count(), 0);
    await reopened.getByRole('button', { name: 'Save social', exact: true }).click();
    await reopened.waitFor({ state: 'detached' });
    assert.deepEqual((payload as { patch: { config: unknown }; revision: number }).patch.config, { ...binding.config, execution: { mode: 'discuss' } });
    assert.equal((payload as { revision: number }).revision, 5);
    const cloud = await edit(page);
    await cloud.getByLabel('Execution mode', { exact: true }).selectOption('work');
    await cloud.getByRole('button', { name: 'Save social', exact: true }).click();
    await cloud.waitFor({ state: 'detached' });
    assert.deepEqual((payload as { patch: { config: unknown }; revision: number }).patch.config, { ...binding.config, execution: { mode: 'work' } });
    assert.equal((payload as { revision: number }).revision, 5);
  } finally { await page.close(); }
});

test('Work binding without any native targets posts hosted Pi execution without a target', async () => {
  const page = await browser.newPage();
  const payloads: unknown[] = [];
  await page.route('**/api/**', route => {
    assert.equal(new URL(route.request().url()).pathname, '/api/socials/bindings');
    payloads.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...binding, id: 'cloud-binding', parentId: 'r' } });
  });
  try {
    await socials(page);
    await page.getByLabel('Selected project', { exact: true }).selectOption('r');
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: 'Bind conversation', exact: true }) });
    await form.getByLabel('Social connection', { exact: true }).selectOption('connection');
    await form.getByLabel('Sender ID', { exact: true }).fill('cloud-sender');
    await form.getByLabel('Chat ID', { exact: true }).fill('cloud-chat');
    await form.getByLabel('Execution mode', { exact: true }).selectOption('work');
    assert.deepEqual(await allowedTargets(page), []);
    assert.equal(await form.getByRole('button', { name: 'Bind conversation', exact: true }).isDisabled(), false);
    await form.getByRole('button', { name: 'Bind conversation', exact: true }).click();
    await form.getByText('Conversation bound to the selected project and thread.', { exact: true }).waitFor();
    assert.deepEqual(payloads, [{ connectionId: 'connection', senderId: 'cloud-sender', chatId: 'cloud-chat', projectId: 'r', threadId: 'v', execution: { mode: 'work' } }]);
  } finally { await page.close(); }
});

test('creating a Work conversation sends canonical execution and rejects a target after the selected project changes', async () => {
  const page = await browser.newPage();
  const payloads: unknown[] = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    assert.equal(new URL(request.url()).pathname, '/api/socials/bindings');
    assert.equal(request.method(), 'POST');
    payloads.push(request.postDataJSON());
    return route.fulfill({ json: { ...binding, id: 'new-binding' } });
  });
  try {
    await socials(page);
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: 'Bind conversation', exact: true }) });
    assert.equal(await form.getByLabel('Execution mode', { exact: true }).count(), 1);
    await form.getByLabel('Social connection', { exact: true }).selectOption('connection');
    await form.getByLabel('Sender ID', { exact: true }).fill('new-sender');
    await form.getByLabel('Chat ID', { exact: true }).fill('new-chat');
    await form.getByLabel('Execution mode', { exact: true }).selectOption('work');
    assert.deepEqual(await allowedTargets(page), ['agent', 'workspace', 'legacy-workspace']);
    assert.equal(await form.getByRole('button', { name: 'Bind conversation', exact: true }).isDisabled(), false);
    await form.getByLabel('Native agent target', { exact: true }).selectOption('agent');
    await page.getByLabel('Selected project', { exact: true }).selectOption('q');
    assert.deepEqual(await allowedTargets(page), ['foreign-agent']);
    assert.equal(await form.getByRole('button', { name: 'Bind conversation', exact: true }).isDisabled(), true);
    assert.deepEqual(payloads, []);
    await form.getByLabel('Native agent target', { exact: true }).selectOption('foreign-agent');
    await form.getByRole('button', { name: 'Bind conversation', exact: true }).click();
    await form.getByText('Conversation bound to the selected project and thread.', { exact: true }).waitFor();
    assert.deepEqual(payloads, [{ connectionId: 'connection', senderId: 'new-sender', chatId: 'new-chat', projectId: 'q', threadId: 'u', execution: { mode: 'work', targetId: 'foreign-agent' } }]);
    await form.getByLabel('Native agent target', { exact: true }).selectOption('');
    const cloudSaved = page.waitForResponse('**/api/socials/bindings');
    await form.getByRole('button', { name: 'Bind conversation', exact: true }).click();
    await cloudSaved;
    assert.deepEqual(payloads.at(-1), { connectionId: 'connection', senderId: 'new-sender', chatId: 'new-chat', projectId: 'q', threadId: 'u', execution: { mode: 'work' } });
    await form.getByLabel('Execution mode', { exact: true }).selectOption('discuss');
    const saved = page.waitForResponse('**/api/socials/bindings');
    await form.getByRole('button', { name: 'Bind conversation', exact: true }).click();
    await saved;
    assert.deepEqual(payloads.at(-1), { connectionId: 'connection', senderId: 'new-sender', chatId: 'new-chat', projectId: 'q', threadId: 'u', execution: { mode: 'discuss' } });
  } finally { await page.close(); }
});
