import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AnywhereClient, AnywhereApiError } from './index.js';
import { NativeHistoryAdoptInputSchema, schemas } from '../contracts/index.js';

const candidate = { nativeWorkspaceId: 'workspace-id', agent: 'claude', sessionId: 'exact-session-id' };
test('native admission client shares the strict generated input, exact identity and encoded source path', async () => {
  assert.equal(schemas.NativeHistoryAdoptInput, NativeHistoryAdoptInputSchema);
  let calls = 0;
  const binding = { id: 'binding-id', ownerId: 'owner-id', sourceId: 'source/with space', projectId: 'project-id', threadId: 'thread-id', agent: candidate.agent, nativeSessionId: candidate.sessionId, gatewaySessionId: candidate.sessionId, createdAt: '2026-10-19T00:00:00.000Z' };
  const result = { binding, sync: { imported: 1, bindings: 1, errors: [] } };
  const server = createServer(async (request, response) => {
    calls++;
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/api/sources/source%2Fwith%20space/history/adopt');
    assert.equal(request.headers.authorization, 'Bearer source-token');
    let body = ''; for await (const chunk of request) body += chunk;
    assert.deepEqual(JSON.parse(body), candidate);
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const client = new AnywhereClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'source-token' });
    for (const extra of [{ projectId: 'guessed-project' }, { threadId: 'chosen-thread' }, { ownerId: 'other-owner' }, { title: 'Session title' }]) {
      await assert.rejects(client.adoptNativeHistory(binding.sourceId, { ...candidate, ...extra }));
    }
    assert.equal(calls, 0, 'scope and content overrides never leave the client');
    assert.deepEqual(await client.adoptNativeHistory(binding.sourceId, candidate), result);
    assert.equal(calls, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('native admission client attempts an unavailable mutation once', async () => {
  let calls = 0;
  const server = createServer((_request, response) => {
    calls++; response.writeHead(503, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { code: 'HISTORY_UNCONFIGURED', message: 'Magpie history access is not configured' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const client = new AnywhereClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'source-token' });
    await assert.rejects(client.adoptNativeHistory('source-id', candidate), error => error instanceof AnywhereApiError && error.code === 'HISTORY_UNCONFIGURED' && error.status === 503);
    assert.equal(calls, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
