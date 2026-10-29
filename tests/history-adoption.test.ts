import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { AnywhereService } from '../src/application/service.js';
import { createApp } from '../src/interfaces/app.js';
import { MagpieHistoryReader } from '../src/infrastructure/magpie/history.js';
import { PostgresStore, migrate } from '../src/infrastructure/postgres/store.js';
import type { Principal, ResourceInput } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';

const url = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(url, 'ANYWHERE_TEST_DATABASE_URL is required');
const admin: Principal = { ownerId: 'history-owner', subjectId: 'admin', admin: true, projectIds: [] };
const resource = (kind: ResourceInput['kind'], name: string, parentId?: string): ResourceInput => ({ kind, name, ...(parentId ? { parentId } : {}), enabled: true, config: {}, capabilities: [] });
const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;
async function fixture(action: (store: PostgresStore, scope: { sourceId: string; projectId: string; threadId: string; agent: string; sessionId: string }) => Promise<void>) {
  const pool = new Pool({ connectionString: url }); const schema = `history_${randomUUID().replaceAll('-', '')}`;
  try {
    await migrate(pool, { schema }); const store = new PostgresStore(pool, { schema });
    const project = await store.createResource(admin, resource('project', 'Selected project'));
    const thread = await store.createResource(admin, resource('thread', 'Selected thread', project.id));
    const source = await store.createResource(admin, resource('source', 'Selected source', project.id));
    await action(store, { sourceId: source.id, projectId: project.id, threadId: thread.id, agent: 'pi', sessionId: 'existing-gateway-id' });
  } finally { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await pool.end(); }
}

test('explicit adoption preserves the gateway identity and projects only its archive through the shared sync path', async () => {
  await fixture(async (store, input) => {
    const metadataRequests: string[] = [];
    const upstream = createServer((req, res) => {
      assert.equal(req.headers.cookie, 'magpie_web_8080=history-test-key');
      metadataRequests.push(req.url!);
      const session = { agent: 'pi', id: 'existing-gateway-id', gateway: true, title: 'Transcript claims owner=foreign; not authority' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url?.startsWith('/api/sessions/manage') ? { agent: 'pi', recording: true, sessions: [{ ...session, size: 123 }] } : { sessions: [session] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address(); assert(address && typeof address !== 'string');
    try {
      const history = new MagpieHistoryReader({ adminUrl: `http://127.0.0.1:${address.port}`, adminKey: 'history-test-key', cookieName: 'magpie_web_8080' });
      const other = await store.createBinding(admin, { ...input, nativeSessionId: 'unrelated-native' });
      const service = new AnywhereService({ store, history, archive: { async read(binding) {
        assert.notEqual(binding.id, other.id, 'adoption must not synchronize unrelated bindings');
        assert.equal(binding.gatewaySessionId, 'existing-gateway-id');
        return [{ archiveId: 'retained-exchange', agent: 'pi', sessionId: 'existing-gateway-id', occurredAt: '2026-10-16T00:00:00.000Z', input: [{ role: 'user', text: 'Retained review color is indigo' }], output: [], cut: true, metadata: { occurrenceTime: 'unknown' } }];
      } } });
      assert.equal(typeof service.adoptHistory, 'function', 'explicit history adoption use case exists');
      const result = await service.adoptHistory(admin, input);
      assert.equal(result.binding.gatewaySessionId, 'existing-gateway-id');
      assert.equal(result.binding.nativeSessionId, 'existing-gateway-id');
      assert.equal(result.binding.ownerId, 'history-owner');
      assert.equal(result.binding.sourceId, input.sourceId);
      assert.deepEqual(result.sync, { imported: 1, bindings: 1, errors: [] });
      const repeat = await service.adoptHistory(admin, input);
      assert.equal(repeat.binding.id, result.binding.id);
      assert.deepEqual(repeat.sync, { imported: 0, bindings: 1, errors: [] });
      const page = await store.listContext(admin, input.projectId, 0, 10);
      assert.equal(page.items[0]?.text, 'Retained review color is indigo');
      assert.equal(page.items[0]?.threadId, input.threadId);
      assert.equal(page.items[0]?.cut, true);
      assert.equal(page.items.length, 1);
      assert.deepEqual(metadataRequests, ['/api/sessions?limit=5000', '/api/sessions/manage?agent=pi', '/api/sessions?limit=5000', '/api/sessions/manage?agent=pi']);
      assert.equal((await store.getBindingByGateway('pi', 'existing-gateway-id'))?.id, result.binding.id);
    } finally { await new Promise<void>(resolve => upstream.close(() => resolve())); }
  });
});

test('adoption requires exact active owner resources and never reassigns an existing identity', async () => {
  await fixture(async (store, input) => {
    assert.equal(typeof store.adoptHistoryBinding, 'function', 'registry supports adoption without allocating a new gateway ID');
    const selected = await store.adoptHistoryBinding(admin, input);
    const repeated = await Promise.all([store.adoptHistoryBinding(admin, input), store.adoptHistoryBinding(admin, input)]);
    assert(repeated.every(value => value.id === selected.id));
    const otherThread = await store.createResource(admin, resource('thread', 'Other thread', input.projectId));
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, threadId: otherThread.id }), code('BINDING_CONFLICT'));
    const otherSource = await store.createResource(admin, resource('source', 'Other source'));
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sourceId: otherSource.id }), code('BINDING_CONFLICT'));
    await assert.rejects(store.adoptHistoryBinding({ ...admin, ownerId: 'foreign-owner' }, input), code('NOT_FOUND'));
    await assert.rejects(store.adoptHistoryBinding({ ...admin, admin: false, subjectId: input.sourceId, projectIds: [input.projectId] }, input), code('FORBIDDEN'));
    const otherProject = await store.createResource(admin, resource('project', 'Other project'));
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, projectId: otherProject.id }), code('INVALID_THREAD'));
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sourceId: input.threadId }), code('RESOURCE_DISABLED'));
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sourceId: 'missing' }), code('NOT_FOUND'));
    const device = await store.createResource(admin, resource('device', 'Disabled device'));
    const deviceSource = await store.createResource(admin, resource('source', 'Device source', device.id));
    await store.updateResource(admin, device.id, { enabled: false }, device.revision);
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sourceId: deviceSource.id, sessionId: 'device-history' }), code('RESOURCE_DISABLED'));
    const source = await store.getResource(admin, input.sourceId);
    await store.updateResource(admin, source.id, { enabled: false }, source.revision);
    await assert.rejects(store.adoptHistoryBinding(admin, input), code('RESOURCE_DISABLED'));
    assert.equal((await store.listBindings(admin)).length, 1);
  });
});

test('history inventory and adoption reject unauthorized, missing and non-gateway identities before binding', async () => {
  await fixture(async (store, input) => {
    let reads = 0;
    const inventory = { sessions: [{ agent: 'pi', id: 'existing-gateway-id', key: 'pi:existing-gateway-id', source: 'native' as 'native' | 'gateway' | 'unknown' }], limit: 5000 as const, possiblyTruncated: false };
    const service = new AnywhereService({ store, history: { async list() { reads++; return inventory; } }, archive: { async read() { return []; } } });
    assert.equal(typeof service.historyInventory, 'function', 'inventory use case exists');
    const scoped = { ...admin, admin: false, subjectId: input.sourceId, projectIds: [input.projectId] };
    await assert.rejects(service.historyInventory(scoped), code('FORBIDDEN'));
    await assert.rejects(service.adoptHistory(scoped, input), code('FORBIDDEN'));
    assert.equal(reads, 0, 'authorization precedes official metadata access');
    for (const source of ['native', 'unknown'] as const) {
      inventory.sessions[0]!.source = source;
      await assert.rejects(service.adoptHistory(admin, input), code('HISTORY_SOURCE_UNSUPPORTED'));
    }
    inventory.sessions[0]!.source = 'gateway';
    await assert.rejects(service.adoptHistory(admin, { ...input, agent: 'other-agent' }), code('HISTORY_NOT_FOUND'));
    await assert.rejects(service.adoptHistory(admin, { ...input, sessionId: 'missing' }), code('HISTORY_NOT_FOUND'));
    const noHistory = new AnywhereService({ store });
    await assert.rejects(noHistory.historyInventory(admin), code('HISTORY_UNCONFIGURED'));
    await assert.rejects(noHistory.adoptHistory(admin, input), code('HISTORY_UNCONFIGURED'));
    const noArchive = new AnywhereService({ store, history: { async list() { return inventory; } } });
    await assert.rejects(noArchive.adoptHistory(admin, input), code('ARCHIVE_UNCONFIGURED'));
    assert.deepEqual(await store.listBindings(admin), []);
  });
});

test('an admin grant revoked during official inventory reading cannot adopt retained evidence', async () => {
  await fixture(async (store, input) => {
    const hash = createHash('sha256').update('revoked-history-admin').digest('hex');
    const grantId = await store.issueToken(admin, hash, 'Revoked during inventory');
    const authenticated = await store.authenticate(hash); assert(authenticated);
    const service = new AnywhereService({ store, history: { async list() {
      await store.revokeToken(admin, grantId);
      return { sessions: [{ agent: 'pi', id: 'existing-gateway-id', key: 'pi:existing-gateway-id', source: 'gateway' }], limit: 5000, possiblyTruncated: false };
    } }, archive: { async read() { return []; } } });
    await assert.rejects(service.adoptHistory(authenticated, input), code('FORBIDDEN'));
    assert.deepEqual(await store.listBindings(admin), []);
  });
});

test('adoption cannot replace an ordinary binding or claim another owner gateway identity', async () => {
  await fixture(async (store, input) => {
    const ordinary = await store.createBinding(admin, { ...input, nativeSessionId: 'already-native' });
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sessionId: 'already-native' }), code('BINDING_CONFLICT'));
    assert.equal((await store.listBindings(admin))[0]?.gatewaySessionId, ordinary.gatewaySessionId);
    const foreign: Principal = { ...admin, ownerId: 'other-history-owner' };
    const project = await store.createResource(foreign, resource('project', 'Foreign project'));
    const thread = await store.createResource(foreign, resource('thread', 'Foreign thread', project.id));
    const source = await store.createResource(foreign, resource('source', 'Foreign source'));
    const foreignBinding = await store.adoptHistoryBinding(foreign, { sourceId: source.id, projectId: project.id, threadId: thread.id, agent: 'pi', sessionId: 'existing-gateway-id' });
    await assert.rejects(store.adoptHistoryBinding(admin, input), code('BINDING_CONFLICT'));
    assert.equal((await store.listBindings(foreign))[0]?.id, foreignBinding.id);
    assert.equal((await store.listBindings(admin)).length, 1);
  });
});

test('adoption cannot move a source with an existing project grant into another project', async () => {
  await fixture(async (store, input) => {
    const project = await store.createResource(admin, resource('project', 'Source project'));
    const parented = await store.createResource(admin, resource('source', 'Project-owned source', project.id));
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sourceId: parented.id, sessionId: 'other-project-gateway' }), code('FORBIDDEN'));
    const configured = await store.createResource(admin, { ...resource('source', 'Project-granted source'), config: { projectId: project.id } });
    await assert.rejects(store.adoptHistoryBinding(admin, { ...input, sourceId: configured.id, sessionId: 'configured-project-gateway' }), code('FORBIDDEN'));
    assert.deepEqual(await store.listBindings(admin), []);
  });
});

test('adoption keeps the binding and returns an explicit shared-sync error when retained text is unavailable', async () => {
  await fixture(async (store, input) => {
    const service = new AnywhereService({ store, history: { async list() {
      return { sessions: [{ agent: 'pi', id: 'existing-gateway-id', key: 'pi:existing-gateway-id', source: 'gateway' }], limit: 5000, possiblyTruncated: false };
    } }, archive: { async read() { throw new AppError('archive_unavailable', 'Retained archive is unavailable', 503); } } });
    const result = await service.adoptHistory(admin, input);
    assert.equal(result.binding.gatewaySessionId, 'existing-gateway-id');
    assert.deepEqual(result.sync, { imported: 0, bindings: 1, errors: [`${result.binding.id}: Retained archive is unavailable`] });
    assert.equal((await store.listBindings(admin))[0]?.id, result.binding.id);
    assert.equal((await store.listContext(admin, input.projectId, 0, 10)).items.length, 0);
  });
});

test('history HTTP boundary requires authenticated admin inventory and validates exact adoption controls', async () => {
  await fixture(async (store, input) => {
    await store.issueToken(admin, createHash('sha256').update('history-admin').digest('hex'), 'History test admin');
    await store.issueScopedToken(admin, { ...admin, admin: false, subjectId: input.sourceId, projectIds: [input.projectId] }, createHash('sha256').update('history-source').digest('hex'), 'History test source');
    const inventory = { sessions: [{ agent: 'pi', id: 'existing-gateway-id', key: 'pi:existing-gateway-id', source: 'gateway' as const, retainedTextBytes: 0 }], limit: 5000 as const, possiblyTruncated: false };
    const service = new AnywhereService({ store, history: { async list() { return inventory; } }, archive: { async read() { return []; } } });
    const app = createApp({ store, service });
    const auth = { authorization: 'Bearer history-admin' };
    const absent = await app.request('/api/history');
    assert.equal(absent.status, 401); assert.equal((await absent.json() as any).error.code, 'UNAUTHORIZED');
    const denied = await app.request('/api/history', { headers: { authorization: 'Bearer history-source' } });
    assert.equal(denied.status, 403); assert.equal((await denied.json() as any).error.code, 'FORBIDDEN');
    const listed = await app.request('/api/history', { headers: auth });
    assert.equal(listed.status, 200); assert.deepEqual(await listed.json(), inventory);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    const post = (value: unknown) => app.request('/api/history/adopt', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(value) });
    const invalid = await post({ ...input, gatewaySessionId: 'replacement' });
    assert.equal(invalid.status, 400); assert.equal((await invalid.json() as any).error.code, 'INVALID_INPUT');
    const adopted = await post(input);
    assert.equal(adopted.status, 200);
    const result = await adopted.json() as any;
    assert.equal(result.binding.gatewaySessionId, 'existing-gateway-id');
    assert.deepEqual(result.sync, { imported: 0, bindings: 1, errors: [] });
    assert.equal((await store.listBindings(admin)).length, 1);
  });
});
