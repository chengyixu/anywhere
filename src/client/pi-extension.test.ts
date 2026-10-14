import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

async function withNativeApi(action: (baseUrl: string, calls: Array<{ path: string; body: any }>) => Promise<void>, subjectId = 'source') {
  const calls: Array<{ path: string; body: any }> = [];
  const stamp = '2026-10-14T00:00:00.000Z';
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer extension-token');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined; calls.push({ path: req.url!, body });
    const value = req.url === '/api/me' ? { ownerId: 'owner', subjectId, admin: false, projectIds: ['project'] }
      : req.url === '/api/bindings' ? { ...body, id: 'binding', ownerId: 'owner', gatewaySessionId: `gateway-${body.nativeSessionId}`, createdAt: stamp }
      : req.url === '/api/context/search' ? { hits: [], semantic: 'unavailable', notice: 'Semantic model not configured' }
      : req.url?.startsWith('/api/context/catchup') ? { items: [], cursor: 0, hasMore: false }
      : req.url === '/api/context/ack' ? { cursor: body.through } : [];
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try { await action(`http://127.0.0.1:${address.port}`, calls); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
function harness() {
  const events = new Map<string, (event: any, ctx: ExtensionContext) => Promise<any>>(); const tools = new Map<string, any>();
  const pi = { on: (name: string, handler: any) => { events.set(name, handler); }, registerTool: (tool: any) => tools.set(tool.name, tool) } as unknown as ExtensionAPI;
  return { pi, events, tools };
}
function context(nativeSessionId: string, baseUrl = 'https://magpie.example.test/v1') {
  return { sessionManager: { getSessionId: () => nativeSessionId }, model: { baseUrl }, ui: { notify: () => {} } } as unknown as ExtensionContext;
}

test('Pi extension binds native identity, injects only Magpie session metadata and retrieves without transcript upload', async () => {
  const path = '../../extensions/anywhere.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.createAnywhereExtension, 'function', 'native Pi extension exists');
  await withNativeApi(async (baseUrl, calls) => {
    const { pi, events, tools } = harness();
    module.createAnywhereExtension({ env: { ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'extension-token', ANYWHERE_SOURCE_ID: 'source', ANYWHERE_PROJECT_ID: 'project', ANYWHERE_THREAD_ID: 'thread', ANYWHERE_MAGPIE_URL: 'https://magpie.example.test/v1' } })(pi);
    assert(!events.has('message_end')); assert(!events.has('turn_end')); assert(!events.has('agent_end'));
    assert.equal(calls.length, 0, 'registration does not read config or send traffic');
    await events.get('session_start')!({ type: 'session_start' }, context('native'));
    assert.deepEqual(calls.map(call => call.path), ['/api/me', '/api/bindings']);
    assert.deepEqual(calls[1]?.body, { sourceId: 'source', projectId: 'project', threadId: 'thread', agent: 'pi', nativeSessionId: 'native' });
    const headers = { authorization: 'Bearer model-private-token', 'X-Existing': 'kept' };
    await events.get('before_provider_headers')!({ type: 'before_provider_headers', headers }, context('native'));
    assert.deepEqual(headers, { authorization: 'Bearer model-private-token', 'X-Existing': 'kept', 'X-Magpie-Session': 'gateway-native' }); assert.equal(calls.length, 2);
    const otherHeaders = { authorization: 'Bearer other-private-token' };
    await events.get('before_provider_headers')!({ type: 'before_provider_headers', headers: otherHeaders }, context('native', 'https://other.example.test/v1'));
    assert.deepEqual(otherHeaders, { authorization: 'Bearer other-private-token' }); assert.equal(calls.length, 2);
    const nextHeaders = { 'x-magpie-session': 'stale' };
    await events.get('before_provider_headers')!({ type: 'before_provider_headers', headers: nextHeaders }, context('second-native'));
    assert.deepEqual(nextHeaders, { 'X-Magpie-Session': 'gateway-second-native' }); assert.equal(calls.length, 3);
    assert.deepEqual([...tools.keys()].sort(), ['anywhere_ack', 'anywhere_catchup', 'anywhere_fetch', 'anywhere_search', 'anywhere_status']);
    const searched = await tools.get('anywhere_search').execute('tool-call', { query: 'phone idea' }, undefined, undefined, context('second-native'));
    assert.deepEqual(searched.structuredContent, { hits: [], semantic: 'unavailable', notice: 'Semantic model not configured' });
    assert.deepEqual(calls[3]?.body, { query: 'phone idea', projectId: 'project', limit: 12, mode: 'hybrid' });
    await tools.get('anywhere_catchup').execute('call', {}, undefined, undefined, context('second-native'));
    assert.equal(calls[4]?.path, '/api/context/catchup?projectId=project&consumer=second-native&limit=30');
    assert(!calls.some(call => call.path === '/api/context/ack'));
    await tools.get('anywhere_ack').execute('call', { through: 0 }, undefined, undefined, context('second-native'));
    assert.deepEqual(calls[5]?.body, { projectId: 'project', consumer: 'second-native', through: 0 });
  });
});

test('Pi extension uses protected config and rejects a token belonging to another source', async () => {
  const path = '../../extensions/anywhere.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.createAnywhereExtension, 'function');
  const root = await mkdtemp(fileURLToPath(new URL('.test-pi-', import.meta.url))); const configPath = join(root, 'pi.json');
  try {
    await withNativeApi(async (baseUrl, calls) => {
      await writeFile(configPath, JSON.stringify({ sourceId: 'source', projectId: 'project', threadId: 'thread', magpieUrl: 'https://magpie.example.test/v1' }), { mode: 0o600 });
      const { pi, events, tools } = harness();
      module.createAnywhereExtension({ env: { ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'extension-token', ANYWHERE_PI_CONFIG: configPath } })(pi);
      const headers = { authorization: 'Bearer model-secret' };
      await assert.rejects(events.get('before_provider_headers')!({ type: 'before_provider_headers', headers }, context('native')), /source identity/i);
      assert.deepEqual(headers, { authorization: 'Bearer model-secret' }); assert.deepEqual(calls.map(call => call.path), ['/api/me']);
      const result = await tools.get('anywhere_search').execute('call', { query: 'hello' }, undefined, undefined, context('native'));
      assert.equal(result.isError, true); assert(!JSON.stringify(result).includes('extension-token'));
    }, 'different-source');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed Pi loader accepts the native extension and canonical tool parameter schemas', async () => {
  const loaderUrl = new URL('core/extensions/loader.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href;
  const { discoverAndLoadExtensions } = await import(loaderUrl);
  const root = await mkdtemp(fileURLToPath(new URL('.test-pi-', import.meta.url)));
  try {
    const extension = fileURLToPath(new URL('../../extensions/anywhere.ts', import.meta.url));
    const loaded = await discoverAndLoadExtensions([extension], root, root);
    assert.deepEqual(loaded.errors, []); assert.equal(loaded.extensions.length, 1);
    const tools = loaded.extensions[0]!.tools;
    assert.equal(tools.size, 5);
    const search = tools.get('anywhere_search')!;
    const parameters = search.definition.parameters as { additionalProperties?: boolean; properties?: Record<string, unknown> };
    assert.equal(parameters.additionalProperties, false);
    assert(!Object.keys(parameters.properties ?? {}).includes('projectId'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unconfigured Pi extension remains inactive and reports explicit unavailability on recall', async () => {
  const path = '../../extensions/anywhere.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.default, 'function');
  const { pi, events, tools } = harness(); module.createAnywhereExtension({ env: {} })(pi);
  await events.get('session_start')!({ type: 'session_start' }, context('native'));
  const headers = { authorization: 'Bearer selected-provider' };
  await events.get('before_provider_headers')!({ type: 'before_provider_headers', headers }, context('native'));
  assert.deepEqual(headers, { authorization: 'Bearer selected-provider' });
  const result = await tools.get('anywhere_search').execute('call', { query: 'hello' }, undefined, undefined, context('native'));
  assert.equal(result.isError, true); assert(JSON.stringify(result).includes('configuration'));
});
