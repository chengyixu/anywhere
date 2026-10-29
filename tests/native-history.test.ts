import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AnywhereService } from '../src/application/service.js';
import { createApp } from '../src/interfaces/app.js';
import { PostgresStore, migrate } from '../src/infrastructure/postgres/store.js';
import type { ArchiveExchange, Principal, Resource, ResourceInput } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';

const url = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(url, 'ANYWHERE_TEST_DATABASE_URL is required');
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname), 'native history tests require an isolated localhost database');
const admin: Principal = { ownerId: 'native-history-owner', subjectId: 'admin', admin: true, projectIds: [] };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const resource = (kind: ResourceInput['kind'], name: string, parentId?: string, config: Record<string, unknown> = {}): ResourceInput => ({ kind, name, ...(parentId ? { parentId } : {}), enabled: true, config, capabilities: [] });
const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;
const inventory = (sessionId = 'exact-new-session', source: 'gateway' | 'native' | 'unknown' = 'gateway') => ({ sessions: [{ agent: 'claude', id: sessionId, key: `claude:${sessionId}`, source }], limit: 5000 as const, possiblyTruncated: false });
const input = { nativeWorkspaceId: 'native-workspace', agent: 'claude', sessionId: 'exact-new-session' };
type Scope = { project: Resource; otherProject: Resource; source: Resource; workspace: Resource; principal: Principal; grantId: string };
async function fixture(action: (store: PostgresStore, scope: Scope) => Promise<void>) {
  const pool = new Pool({ connectionString: url }); const schema = `native_history_${randomUUID().replaceAll('-', '')}`;
  try {
    await migrate(pool, { schema }); const store = new PostgresStore(pool, { schema });
    const project = await store.createResource(admin, resource('project', 'Registered project'));
    const otherProject = await store.createResource(admin, resource('project', 'Other project'));
    const device = await store.createResource(admin, resource('device', 'Native device'));
    const source = await store.createResource(admin, { ...resource('source', 'Native source', device.id), capabilities: ['runtime'] });
    const workspace = await store.createResource(admin, resource('workspace', 'Existing registered pane', project.id, { sourceId: source.id, nativeWorkspaceId: input.nativeWorkspaceId, terminalId: 'stale-pane-id' }));
    const grantId = await store.issueScopedToken(admin, { ...admin, admin: false, subjectId: source.id, projectIds: [project.id, otherProject.id] }, hash('native-source-token'), 'Native connector');
    const principal = await store.authenticate(hash('native-source-token')); assert(principal);
    await store.issueToken(admin, hash('native-admin-token'), 'Test owner refresh');
    await action(store, { project, otherProject, source, workspace, principal, grantId });
  } finally { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await pool.end(); }
}
const adopt = (service: AnywhereService, scope: Scope, value = input) => service.adoptNativeHistory(scope.principal, scope.source.id, value);

test('source token admits exact new native history once and existing periodic refresh imports later evidence', async () => {
  await fixture(async (store, scope) => {
    let reads = 0; const exchanges: ArchiveExchange[] = [{ archiveId: 'initial', agent: input.agent, sessionId: input.sessionId, occurredAt: '2026-10-19T01:00:00.000Z', input: [{ role: 'user', text: 'Newest native project work is a cobalt telescope' }], output: [], cut: false, metadata: {} }];
    const service = new AnywhereService({ store, history: { async list() { reads++; return { ...inventory(), sessions: [...inventory().sessions, { agent: 'codex', id: 'foreign-unselected', key: 'codex:foreign-unselected', source: 'gateway' }] }; } }, archive: { async read(binding) { assert.equal(binding.gatewaySessionId, input.sessionId); assert.equal(binding.agent, input.agent); return exchanges; } } });
    assert.equal(typeof service.adoptNativeHistory, 'function', 'new native sessions need a source-scoped admission use case');
    const first = await adopt(service, scope);
    assert.equal(first.binding.sourceId, scope.source.id); assert.equal(first.binding.projectId, scope.project.id);
    assert.equal(first.binding.nativeSessionId, input.sessionId); assert.equal(first.binding.gatewaySessionId, input.sessionId);
    assert.deepEqual(first.sync, { imported: 1, bindings: 1, errors: [] });
    const thread = await store.getResource(scope.principal, first.binding.threadId);
    assert.equal(thread.kind, 'thread'); assert.equal(thread.parentId, scope.project.id);
    const repeated = await Promise.all([adopt(service, scope), adopt(service, scope)]);
    assert(repeated.every(value => value.binding.id === first.binding.id && value.binding.threadId === thread.id && value.sync.imported === 0));
    assert.equal((await store.listResources(admin, 'thread')).length, 1);
    assert.equal(reads, 3);
    const page = await store.listContext(scope.principal, scope.project.id, 0, 10);
    assert.deepEqual(page.items.map(item => [item.text, item.threadId]), [['Newest native project work is a cobalt telescope', thread.id]]);
    exchanges.push({ ...exchanges[0]!, archiveId: 'later', input: [{ role: 'assistant', text: 'Later native work completed the cobalt telescope' }] });
    assert.deepEqual(await service.refreshArchives(), { imported: 1, errors: [] });
    assert.equal((await store.listContext(scope.principal, scope.project.id, 0, 10)).items[1]?.text, 'Later native work completed the cobalt telescope');
    const app = createApp({ store, service });
    const response = await app.request(`/api/sources/${scope.source.id}/history/adopt`, { method: 'POST', headers: { authorization: 'Bearer native-source-token', 'content-type': 'application/json' }, body: JSON.stringify(input) });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const outcome = await response.json() as any;
    assert.deepEqual(Object.keys(outcome).sort(), ['binding', 'sync']); assert.equal(outcome.binding.id, first.binding.id);
    assert.equal((await app.request('/api/history', { headers: { authorization: 'Bearer native-source-token' } })).status, 403);
  });
});

test('native admission rejects wrong identity, owner, project grant and unregistered workspace before inventory', async () => {
  await fixture(async (store, scope) => {
    let reads = 0; const service = new AnywhereService({ store, history: { async list() { reads++; return inventory(); } }, archive: { async read() { return []; } } });
    await assert.rejects(service.adoptNativeHistory({ ...scope.principal, subjectId: 'wrong-source' }, scope.source.id, input), code('FORBIDDEN'));
    await assert.rejects(service.adoptNativeHistory({ ...scope.principal, ownerId: 'foreign-owner' }, scope.source.id, input), code('FORBIDDEN'));
    await assert.rejects(service.adoptNativeHistory({ ...scope.principal, grantId: undefined, projectIds: [scope.otherProject.id] }, scope.source.id, input), code('FORBIDDEN'));
    await assert.rejects(adopt(service, scope, { ...input, nativeWorkspaceId: 'unregistered' }), code('NATIVE_WORKSPACE_NOT_FOUND'));
    assert.equal(reads, 0); assert.deepEqual(await store.listBindings(admin), []); assert.deepEqual(await store.listResources(admin, 'thread'), []);
  });
});

test('native admission fails closed on disabled source ancestry, project and workspace registration', async () => {
  for (const target of ['source', 'device', 'project', 'workspace'] as const) await fixture(async (store, scope) => {
    let reads = 0; const service = new AnywhereService({ store, history: { async list() { reads++; return inventory(); } }, archive: { async read() { return []; } } });
    const selected = target === 'device' ? await store.getResource(admin, scope.source.parentId!) : scope[target];
    await store.updateResource(admin, selected.id, { enabled: false }, selected.revision);
    await assert.rejects(adopt(service, scope), code('RESOURCE_DISABLED'));
    assert.equal(reads, 0); assert.deepEqual(await store.listBindings(admin), []);
  });
});

test('native admission accepts same-project registered panes but rejects ambiguous project mappings', async () => {
  await fixture(async (store, scope) => {
    await store.createResource(admin, resource('workspace', 'Another registered pane', scope.project.id, { sourceId: scope.source.id, nativeWorkspaceId: input.nativeWorkspaceId, terminalId: 'other-stale-pane' }));
    const service = new AnywhereService({ store, history: { async list() { return inventory(); } }, archive: { async read() { return []; } } });
    const first = await adopt(service, scope); assert.equal(first.binding.projectId, scope.project.id);
    await store.createResource(admin, resource('workspace', 'Ambiguous registration', scope.otherProject.id, { sourceId: scope.source.id, nativeWorkspaceId: input.nativeWorkspaceId }));
    await assert.rejects(adopt(service, scope), code('NATIVE_WORKSPACE_CONFLICT'));
  });
});

test('official inventory await cannot outlive revoked token, changed project grant, disabled ancestry or remapped registration', async () => {
  for (const change of ['revoke', 'grant', 'source', 'project', 'workspace', 'remove', 'remap'] as const) await fixture(async (store, scope) => {
    const service = new AnywhereService({ store, history: { async list() {
      if (change === 'revoke') await store.revokeToken(admin, scope.grantId);
      else if (change === 'grant') {
        const pool = new Pool({ connectionString: url });
        try { await pool.query(`UPDATE ${store.schema}.tokens SET principal=jsonb_set(principal,'{projectIds}',$2::jsonb) WHERE id=$1`, [scope.grantId, JSON.stringify([scope.otherProject.id])]); } finally { await pool.end(); }
      } else if (change === 'remove') await store.removeResource(admin, scope.workspace.id);
      else if (change === 'remap') await store.updateResource(admin, scope.workspace.id, { parentId: scope.otherProject.id }, scope.workspace.revision);
      else { const selected = scope[change]; await store.updateResource(admin, selected.id, { enabled: false }, selected.revision); }
      return inventory();
    } }, archive: { async read() { assert.fail('archive must not be read after authority changed'); } } });
    const expected = change === 'revoke' || change === 'grant' ? 'FORBIDDEN' : change === 'remap' ? 'NATIVE_WORKSPACE_CONFLICT' : change === 'remove' ? 'NATIVE_WORKSPACE_NOT_FOUND' : 'RESOURCE_DISABLED';
    await assert.rejects(adopt(service, scope), code(expected));
    assert.deepEqual(await store.listBindings(admin), []); assert.deepEqual(await store.listResources(admin, 'thread'), []);
  });
});

test('native admission selects only exact gateway agent and id and reports missing or native-only candidates as retryable 404', async () => {
  await fixture(async (store, scope) => {
    for (const listing of [inventory('different-session'), inventory(input.sessionId, 'native'), inventory(input.sessionId, 'unknown'), { ...inventory(), sessions: [{ ...inventory().sessions[0]!, agent: 'codex', key: `codex:${input.sessionId}` }] }]) {
      const service = new AnywhereService({ store, history: { async list() { return listing; } }, archive: { async read() { assert.fail('unselected identity'); } } });
      await assert.rejects(adopt(service, scope), (error: unknown) => error instanceof AppError && error.code === 'HISTORY_NOT_FOUND' && error.status === 404);
    }
    assert.deepEqual(await store.listBindings(admin), []); assert.deepEqual(await store.listResources(admin, 'thread'), []);
  });
});

test('native admission preserves existing exact bindings and rejects ordinary, foreign and different-project collisions', async () => {
  for (const collision of ['exact', 'ordinary', 'foreign', 'project'] as const) await fixture(async (store, scope) => {
    const owner = collision === 'foreign' ? { ...admin, ownerId: 'foreign-owner' } : admin;
    const project = collision === 'foreign' ? await store.createResource(owner, resource('project', 'Foreign')) : collision === 'project' ? scope.otherProject : scope.project;
    const source = collision === 'foreign' ? await store.createResource(owner, resource('source', 'Foreign source')) : scope.source;
    const thread = await store.createResource(owner, resource('thread', 'Already selected by owner', project.id));
    const existing = collision === 'ordinary'
      ? await store.createBinding(owner, { sourceId: source.id, projectId: project.id, threadId: thread.id, agent: input.agent, nativeSessionId: input.sessionId })
      : await store.adoptHistoryBinding(owner, { sourceId: source.id, projectId: project.id, threadId: thread.id, agent: input.agent, sessionId: input.sessionId });
    const service = new AnywhereService({ store, history: { async list() { return inventory(); } }, archive: { async read() { return []; } } });
    if (collision === 'exact') assert.deepEqual((await adopt(service, scope)).binding, existing);
    else await assert.rejects(adopt(service, scope), code('BINDING_CONFLICT'));
    assert.equal((await store.listResources(admin, 'thread')).length, collision === 'foreign' ? 0 : 1, 'failed admission must not leave a generated thread');
  });
});

test('source HTTP admission rejects client scope overrides and wrong source without exposing inventory', async () => {
  await fixture(async (store, scope) => {
    let reads = 0; const service = new AnywhereService({ store, history: { async list() { reads++; return inventory(); } }, archive: { async read() { return []; } } });
    const app = createApp({ store, service });
    const post = (sourceId: string, body: unknown) => app.request(`/api/sources/${sourceId}/history/adopt`, { method: 'POST', headers: { authorization: 'Bearer native-source-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const wrong = await post('different-source', input); assert.equal(wrong.status, 403); assert.equal((await wrong.json() as any).error.code, 'FORBIDDEN');
    const override = await post(scope.source.id, { ...input, projectId: scope.otherProject.id }); assert.equal(override.status, 400); assert.equal((await override.json() as any).error.code, 'INVALID_INPUT');
    const deniedAdmin = await app.request('/api/history/adopt', { method: 'POST', headers: { authorization: 'Bearer native-source-token', 'content-type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(deniedAdmin.status, 403); assert.equal(reads, 0);
  });
});
