import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AnywhereService } from '../application/service.js';
import type { Store } from '../domain/ports.js';
import { AppError } from '../domain/ports.js';
import type { Principal, Resource, Run } from '../contracts/index.js';

const principal: Principal = { ownerId: 'owner', subjectId: 'admin', admin: true, projectIds: ['project'] };
const timestamp = '2026-10-14T00:00:00.000Z';
const run: Run = { id: 'run', ownerId: 'owner', projectId: 'project', threadId: 'thread', requestId: 'request', input: 'hello', output: 'done', mode: 'discuss', state: 'completed', createdAt: timestamp, updatedAt: timestamp };
const resource: Resource = { id: 'project', ownerId: 'owner', kind: 'project', name: 'Project', enabled: true, config: {}, capabilities: [], revision: 1, createdAt: timestamp, updatedAt: timestamp };
const tokenHash = createHash('sha256').update('admin-token').digest('hex');
function fixture() {
  const tokens = new Map([[tokenHash, principal]]); const revoked: string[] = []; let cursor = 0;
  const store = {
    health: async () => true, close: async () => {}, authenticate: async (hash: string) => tokens.get(hash) ?? null,
    issueScopedToken: async (p: Principal, claims: Principal, hash: string, label: string) => { assert.deepEqual(p, principal); assert.equal(claims.ownerId, 'owner'); assert.equal(claims.admin, false); assert.equal(label, 'Device'); tokens.set(hash, claims); return 'token-id'; },
    revokeToken: async (p: Principal, id: string) => { assert.deepEqual(p, principal); revoked.push(id); },
    listResources: async (p: Principal, kind: unknown) => { assert.equal(p.ownerId, 'owner'); assert.equal(kind, 'project'); return [resource]; },
    getResource: async () => resource,
    createResource: async (p: Principal, input: any) => ({ ...resource, ...input, ownerId: p.ownerId }),
    updateResource: async (_p: Principal, _id: string, _patch: any, revision: number) => { if (revision !== 1) throw new AppError('REVISION_CONFLICT', 'Resource revision has changed', 409); return { ...resource, revision: 2 }; },
    removeResource: async () => {}, listBindings: async () => [],
    createBinding: async (p: Principal, input: any) => ({ ...input, id: 'binding', ownerId: p.ownerId, gatewaySessionId: 'opaque', createdAt: timestamp }),
    listContext: async (_p: Principal, project: string, after: number, limit: number) => { assert.equal(project, 'project'); assert.equal(after, 0); assert.equal(limit, 30); return { items: [], cursor: 9, hasMore: false }; },
    fetchContext: async (_p: Principal, id: string, neighbors: number) => { assert.equal(id, 'item'); assert.equal(neighbors, 2); return []; },
    getCursor: async () => cursor, ackCursor: async (_p: Principal, consumer: string, project: string, through: number) => { assert.equal(consumer, 'device'); assert.equal(project, 'project'); cursor = through; return cursor; },
    searchLexical: async () => [], searchVector: async () => [],
    listRuns: async () => [run], getRun: async (p: Principal, id: string) => { assert.equal(p.ownerId, 'owner'); if (id !== 'run') throw new AppError('NOT_FOUND', 'Run not found', 404); return run; },
    createRun: async (p: Principal, input: any) => ({ run: { ...run, ...input, ownerId: p.ownerId, state: 'queued' as const, output: '' }, duplicate: false }),
    updateRun: async (_id: string, state: Run['state'], output: string) => ({ ...run, state, output }),
    claimRuntime: async (_p: Principal, source: string) => { assert.equal(source, 'source'); return null; },
    completeRuntime: async (_p: Principal, source: string, id: string, result: any) => { assert.equal(source, 'source'); assert.equal(id, 'task'); return { ...run, ...result }; },
    bindSocial: async (_p: Principal, input: any) => ({ ...resource, kind: 'social' as const, config: input }),
  } satisfies Partial<Store>;
  return { store: store as unknown as Store, service: new AnywhereService({ store: store as unknown as Store }), tokens, revoked, cursor: () => cursor };
}

const json = (body: unknown) => ({ method: 'POST', headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
test('Hono REST authenticates, validates shared DTOs, preserves store errors and scopes token issuance', async () => {
  const { createApp } = await import('./app.js'); const f = fixture(); const app = createApp(f);
  const request = (path: string, init?: RequestInit) => app.request(`/api${path}`, init ?? { headers: { authorization: 'Bearer admin-token' } });
  assert.equal((await request('/health', {})).status, 200);
  assert.deepEqual(await (await request('/me')).json(), principal);
  assert.equal((await request('/me', {})).status, 401);
  assert.deepEqual(await (await request('/me', {})).json(), { error: { code: 'UNAUTHORIZED', message: 'A valid Anywhere bearer token is required' } });
  assert.deepEqual(await (await request('/resources?kind=project')).json(), [resource]);
  assert.equal((await request('/resources?kind=secret')).status, 400);
  const created = await request('/resources', json({ kind: 'project', name: ' New ', ownerId: 'attacker' }));
  assert.equal(created.status, 201); assert.equal((await created.json() as any).ownerId, 'owner');
  const invalid = await request('/resources', json({ kind: 'project', name: '' }));
  assert.equal(invalid.status, 400); assert.equal((await invalid.json() as any).error.code, 'INVALID_INPUT');
  const malformed = await request('/resources', { ...json({}), body: '{' });
  assert.equal(malformed.status, 400); assert.equal((await malformed.json() as any).error.code, 'INVALID_JSON');
  const conflict = await request('/resources/project', { ...json({ patch: { name: 'n' }, revision: 2 }), method: 'PATCH' });
  assert.equal(conflict.status, 409); assert.equal((await conflict.json() as any).error.code, 'REVISION_CONFLICT');
  const minted = await (await request('/tokens', json({ subjectId: 'device', projectIds: ['project'], label: 'Device', admin: true, ownerId: 'attacker' }))).json() as any;
  assert.equal(minted.id, 'token-id'); assert.ok(minted.token.length >= 32);
  const device = await request('/me', { headers: { authorization: `Bearer ${minted.token}` } });
  assert.deepEqual(await device.json(), { ownerId: 'owner', subjectId: 'device', admin: false, projectIds: ['project'] });
  assert.equal((await request('/tokens', { ...json({ subjectId: 'd', projectIds: [], label: 'D' }), headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' } })).status, 403);
  assert.equal((await request('/tokens/token-id', { method: 'DELETE', headers: { authorization: 'Bearer admin-token' } })).status, 200); assert.deepEqual(f.revoked, ['token-id']);
  const accepted = await request('/runs', json({ projectId: 'project', threadId: 'thread', requestId: 'r', input: 'input' }));
  assert.equal(accepted.status, 202); assert.equal((await accepted.json() as any).state, 'queued');
  assert.equal((await request('/runs', json({ projectId: 'project', threadId: 'thread', requestId: 'work', input: 'input', mode: 'work' }))).status, 202);
  assert.equal((await request('/runs', json({ projectId: 'project', threadId: 'thread', requestId: 'attach', input: 'input', mode: 'attach' }))).status, 400);
  assert.equal((await request('/archive/sync', json({}))).status, 503);
});

test('context catchup is read-only, runtime results validated and SSE reconnect starts with durable state', async () => {
  const { createApp } = await import('./app.js'); const f = fixture(); const app = createApp({ ...f, ssePollMs: 5 });
  const auth = { authorization: 'Bearer admin-token' };
  const page = await app.request('/api/context/catchup?projectId=project&consumer=device', { headers: auth });
  assert.deepEqual(await page.json(), { items: [], cursor: 9, hasMore: false }); assert.equal(f.cursor(), 0);
  const ack = await app.request('/api/context/ack', json({ projectId: 'project', consumer: 'device', through: 9 })); assert.deepEqual(await ack.json(), { cursor: 9 });
  assert.equal((await app.request('/api/context/item?neighbors=-1', { headers: auth })).status, 400);
  assert.deepEqual(await (await app.request('/api/context/item', { headers: auth })).json(), []);
  assert.equal(await (await app.request('/api/runtime/source/claim', { ...json({}) })).json(), null);
  assert.equal((await app.request('/api/runtime/source/tasks/task/complete', json({ state: 'ack', output: '' }))).status, 400);
  assert.equal((await app.request('/api/runtime/source/tasks/task/complete', json({ state: 'unknown', output: 'partial' }))).status, 200);
  const sse = await app.request('/api/runs/run/events', { headers: { ...auth, 'last-event-id': 'old' } });
  assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/); const events = await sse.text();
  assert.match(events, /event: state\n/); assert.ok(events.includes('"state":"completed"')); assert.ok(events.includes('"output":"done"'));
  const absent = await app.request('/api/runs/absent/events', { headers: auth }); assert.equal(absent.status, 404); assert.equal((await absent.json() as any).error.code, 'NOT_FOUND');
});

test('active SSE observes durable state changes and disconnects revoked tokens', async () => {
  const { createApp } = await import('./app.js'); const f = fixture(); let state: Run = { ...run, state: 'running', output: '' }; let reads = 0;
  f.store.getRun = async () => { reads++; return state; };
  const app = createApp({ ...f, ssePollMs: 2 });
  const response = await app.request('/api/runs/run/events', { headers: { authorization: 'Bearer admin-token' } });
  const reader = response.body!.getReader(); const first = await reader.read(); assert.ok(new TextDecoder().decode(first.value).includes('"state":"running"'));
  state = { ...state, state: 'completed', output: 'persisted answer', updatedAt: '2026-10-14T00:00:01.000Z' };
  let remainder = ''; while (true) { const value = await reader.read(); if (value.done) break; remainder += new TextDecoder().decode(value.value); }
  assert.ok(remainder.includes('persisted answer')); assert.ok(reads >= 2);
  state = { ...run, state: 'running' }; const revoked = await app.request('/api/runs/run/events', { headers: { authorization: 'Bearer admin-token' } });
  const next = revoked.body!.getReader(); await next.read(); f.tokens.clear();
  let failure = ''; while (true) { const value = await next.read(); if (value.done) break; failure += new TextDecoder().decode(value.value); }
  assert.ok(failure.includes('UNAUTHORIZED'));
});

test('CORS allows exact origins and static hosting prevents traversal, symlink and API SPA fallback', async () => {
  const { createApp } = await import('./app.js'); const root = await mkdtemp(resolve('src/interfaces/.test-web-')); const outside = join(root, '../private-test.txt');
  await writeFile(join(root, 'index.html'), '<h1>Anywhere</h1>'); await writeFile(outside, 'private'); await symlink(outside, join(root, 'escape.txt'));
  try {
    const app = createApp({ ...fixture(), corsOrigins: ['https://app.example'], webRoot: root });
    const allowed = await app.request('/api/me', { headers: { authorization: 'Bearer admin-token', origin: 'https://app.example' } }); assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example');
    const denied = await app.request('/api/me', { headers: { authorization: 'Bearer admin-token', origin: 'https://app.example.attacker' } }); assert.equal(denied.headers.get('access-control-allow-origin'), null);
    const preflight = await app.request('/api/runs', { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } }); assert.equal(preflight.status, 204);
    assert.equal((await app.request('/thread/t')).status, 200); assert.equal((await app.request('/escape.txt')).status, 404);
    assert.equal((await app.request('/%2e%2e%2fprivate-test.txt')).status, 404); assert.equal((await app.request('/api/unknown', { headers: { authorization: 'Bearer admin-token' } })).status, 404);
    assert.equal((await app.request('/missing.js')).status, 404);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { force: true }); }
});
