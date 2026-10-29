import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { AnywhereClient, AnywhereApiError } from './index.js';

const stamp = '2026-10-14T00:00:00.000Z';
const resource = { id: 'p', ownerId: 'owner', kind: 'project', name: 'Project', enabled: true, config: {}, capabilities: [], revision: 1, createdAt: stamp, updatedAt: stamp };
const binding = { id: 'b', ownerId: 'owner', sourceId: 's', projectId: 'p', threadId: 't', agent: 'pi', nativeSessionId: 'native', gatewaySessionId: 'gateway', createdAt: stamp };
const run = { id: 'r', ownerId: 'owner', projectId: 'p', threadId: 't', requestId: 'req', input: 'hello', output: '', mode: 'discuss', state: 'queued', createdAt: stamp, updatedAt: stamp };
const health = { status: 'ok', version: '0.1.0', database: 'ready', agent: 'unconfigured', archive: 'unconfigured', embeddings: 'unconfigured' };
async function body(req: IncomingMessage) { let text = ''; for await (const chunk of req) text += chunk; return text ? JSON.parse(text) : undefined; }
async function withServer(handler: (path: string, method: string, value: unknown, token: string | undefined) => { status?: number; value: unknown; headers?: Record<string, string> }, action: (client: AnywhereClient) => Promise<void>) {
  const server = createServer(async (req, res) => {
    const result = handler(req.url!, req.method!, await body(req), req.headers.authorization);
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json', ...result.headers });
    res.end(JSON.stringify(result.value));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try { await action(new AnywhereClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'private-token' })); }
  finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test('HTTP client shares typed resource, binding, context, run, social, and runtime routes', async () => {
  const calls: Array<{ path: string; method: string; value: unknown }> = [];
  const responses: unknown[] = [health, { ownerId: 'owner', subjectId: 'subject', admin: true, projectIds: ['p'] }, [resource], resource, resource, { ok: true }, [binding], binding, { hits: [], semantic: 'unavailable', notice: 'not configured' }, [], { items: [], cursor: 0, hasMore: false }, { cursor: 0 }, [run], run, run, run, { imported: 2, bindings: 1, errors: [] }, resource, { id: 'task', runId: 'r', targetId: 'target', input: 'hello', mode: 'work' }, run];
  await withServer((path, method, value, token) => {
    assert.equal(token, 'Bearer private-token'); calls.push({ path, method, value });
    return { value: responses.shift() };
  }, async client => {
    await client.health(); await client.me(); await client.listResources('project');
    await client.createResource({ kind: 'project', name: 'Project' });
    await client.updateResource('p', { name: 'Rename' }, 1); await client.removeResource('p');
    await client.listBindings(); await client.bindSession({ sourceId: 's', projectId: 'p', threadId: 't', agent: 'pi', nativeSessionId: 'native' });
    await client.search({ query: 'hello', projectId: 'p' }); await client.fetchContext('item/with space', 0);
    await client.catchup('p', 'consumer?&', 30); await client.ack({ projectId: 'p', consumer: 'native', through: 0 });
    await client.listRuns('t'); await client.submitRun({ projectId: 'p', threadId: 't', requestId: 'req', input: 'hello' });
    await client.getRun('r'); await client.cancelRun('r'); await client.syncArchive();
    await client.bindSocial({ connectionId: 'social', senderId: 'sender', chatId: 'chat', projectId: 'p', threadId: 't' });
    await client.claimRuntime('s'); await client.completeRuntime('s', 'task', { state: 'unknown', output: '', error: 'Outcome unknown' });
  });
  assert.equal(responses.length, 0);
  assert.deepEqual(calls.map(v => [v.method, v.path]), [
    ['GET', '/api/health'], ['GET', '/api/me'], ['GET', '/api/resources?kind=project'], ['POST', '/api/resources'], ['PATCH', '/api/resources/p'], ['DELETE', '/api/resources/p'], ['GET', '/api/bindings'], ['POST', '/api/bindings'], ['POST', '/api/context/search'], ['GET', '/api/context/item%2Fwith%20space?neighbors=0'], ['GET', '/api/context/catchup?projectId=p&consumer=consumer%3F%26&limit=30'], ['POST', '/api/context/ack'], ['GET', '/api/runs?threadId=t'], ['POST', '/api/runs'], ['GET', '/api/runs/r'], ['POST', '/api/runs/r/cancel'], ['POST', '/api/archive/sync'], ['POST', '/api/socials/bindings'], ['POST', '/api/runtime/s/claim'], ['POST', '/api/runtime/s/tasks/task/complete'],
  ]);
  assert.deepEqual(calls[3]?.value, { kind: 'project', name: 'Project', enabled: true, config: {}, capabilities: [] });
  assert.deepEqual(calls[4]?.value, { patch: { name: 'Rename' }, revision: 1 });
  assert.deepEqual(calls[8]?.value, { query: 'hello', projectId: 'p', limit: 12, mode: 'hybrid' });
});

test('run-list client encodes request recovery filters without changing existing calls', async () => {
  const calls: string[] = [];
  await withServer(path => { calls.push(path); return { value: [run] }; }, async client => {
    assert.deepEqual(await client.listRuns(), [run]);
    assert.deepEqual(await client.listRuns('t'), [run]);
    assert.deepEqual(await client.listRuns('thread?& /', 'request?& /请求'), [run]);
    assert.deepEqual(await client.listRuns(undefined, 'req'), [run]);
  });
  assert.deepEqual(calls, ['/api/runs', '/api/runs?threadId=t', '/api/runs?threadId=thread%3F%26+%2F&requestId=request%3F%26+%2F%E8%AF%B7%E6%B1%82', '/api/runs?requestId=req']);
});

test('run-list client rejects empty and oversized IDs before sending a request', async () => {
  let requests = 0;
  await withServer(() => { requests++; return { value: [] }; }, async client => {
    for (const [threadId, requestId] of [[undefined, ''], [undefined, 'x'.repeat(257)], ['', 'req'], ['x'.repeat(257), 'req']]) {
      await assert.rejects(client.listRuns(threadId, requestId), (error: unknown) => error instanceof Error && error.name === 'ZodError');
    }
  });
  assert.equal(requests, 0);
});

test('HTTP failures carry safe status/code and mutations are never retried', async () => {
  let requests = 0;
  await withServer(() => { requests++; return { status: 503, value: { error: { code: 'unavailable', message: 'private-token unavailable' } } }; }, async client => {
    await assert.rejects(client.createResource({ kind: 'device', name: 'Mac' }), (error: unknown) => {
      assert(error instanceof AnywhereApiError); assert.equal(error.status, 503); assert.equal(error.code, 'unavailable');
      assert(!error.message.includes('private-token')); return true;
    });
  });
  assert.equal(requests, 1);
});

test('invalid wire data is rejected and invalid inputs do not leave the process', async () => {
  let requests = 0;
  await withServer(() => { requests++; return { value: { hits: [] } }; }, async client => {
    await assert.rejects(client.search({ query: ' ' })); assert.equal(requests, 0);
    await assert.rejects(client.search({ query: 'hello' }), (error: unknown) => error instanceof AnywhereApiError && error.code === 'invalid_response');
    await assert.rejects(client.updateResource('p', {}, 0)); assert.equal(requests, 1);
  });
});

test('runtime claim rejects unexpected server execution fields instead of silently stripping them', async () => {
  await withServer(() => ({ value: { id: 'task', runId: 'r', targetId: 'target', input: 'hello', mode: 'work', command: 'arbitrary shell' } }), async client => {
    await assert.rejects(client.claimRuntime('s'), (error: unknown) => error instanceof AnywhereApiError && error.code === 'invalid_response');
  });
});

test('client rejects credential-bearing URLs, remote cleartext, and token header injection', () => {
  for (const baseUrl of ['https://user:password@example.test', 'http://example.test', 'https://example.test/path', 'https://example.test?token=x']) {
    assert.throws(() => new AnywhereClient({ baseUrl, token: 'safe' }));
  }
  assert.throws(() => new AnywhereClient({ baseUrl: 'https://example.test', token: 'secret\r\nInjected: x' }));
});

test('redirects are rejected without sending credentials to the destination', async () => {
  await withServer(() => ({ status: 307, headers: { location: 'http://127.0.0.1:1/leak' }, value: {} }), async client => {
    await assert.rejects(client.me(), (error: unknown) => error instanceof AnywhereApiError && error.status === 307);
  });
});
