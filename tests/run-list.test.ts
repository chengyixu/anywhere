import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { AnywhereService } from '../src/application/service.js';
import type { Principal, ResourceInput, Run } from '../src/contracts/index.js';
import { PostgresStore, hashToken, migrate } from '../src/infrastructure/postgres/store.js';
import { createApp } from '../src/interfaces/app.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required; run-list tests never silently skip');
const parsed = new URL(databaseUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), 'Run-list tests require isolated local PostgreSQL');
assert.match(parsed.pathname, /test/, 'Run-list tests require a test database');
const admin: Principal = { ownerId: 'owner-a', subjectId: 'admin-a', admin: true, projectIds: [] };
const foreign: Principal = { ownerId: 'owner-b', subjectId: 'admin-b', admin: true, projectIds: [] };
const resource = (kind: ResourceInput['kind'], name: string, parentId?: string): ResourceInput => ({ kind, name, enabled: true, config: {}, capabilities: [], ...(parentId === undefined ? {} : { parentId }) });
const headers = { authorization: 'Bearer run-list-admin' };

async function fixture(action: (store: PostgresStore, app: ReturnType<typeof createApp>, service: AnywhereService) => Promise<void>) {
  const schema = `run_list_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await migrate(pool, { schema });
    const store = new PostgresStore(pool, { schema });
    await store.bootstrapToken(admin, hashToken('run-list-admin'), 'Run-list admin');
    const service = new AnywhereService({ store });
    await action(store, createApp({ store, service }), service);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

async function conversation(store: PostgresStore, principal = admin) {
  const project = await store.createResource(principal, resource('project', 'Run recovery'));
  const thread = await store.createResource(principal, resource('thread', 'Conversation', project.id));
  return { project, thread };
}

test('requestId filters in PostgreSQL before the ascending 500-run limit', () => fixture(async (store, app, service) => {
  const { project, thread } = await conversation(store);
  const runs: Run[] = [];
  for (let index = 0; index < 500; index++) {
    const { run } = await store.createRun(admin, { projectId: project.id, threadId: thread.id, requestId: `request-${index}`, input: `Message ${index}`, mode: 'discuss' });
    runs.push(run);
  }
  const accepted = await app.request('/api/runs', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.id, threadId: thread.id, requestId: 'request-500', input: 'Accepted after the first page' }) });
  assert.equal(accepted.status, 202);
  const lastRun = await accepted.json() as Run;
  const firstPage = runs;
  assert.deepEqual(await store.listRuns(admin, thread.id), firstPage);
  assert.deepEqual(await store.listRuns(admin, thread.id, 'request-500'), [lastRun]);
  assert.deepEqual(await service.listRuns(admin, thread.id, 'request-500'), [lastRun]);
  assert.deepEqual(await store.listRuns(admin, undefined, 'request-500'), [lastRun]);
  const recovered = await app.request(`/api/runs?${new URLSearchParams({ threadId: thread.id, requestId: 'request-500' })}`, { headers });
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), [lastRun]);
  assert.deepEqual(await store.listRuns(admin, thread.id, ''), [], 'An empty internal filter must never broaden the list');
  assert.deepEqual(await store.listRuns(admin, thread.id), firstPage, 'Recovery must preserve the unfiltered page');
}));

test('HTTP request recovery preserves owner/project/thread scope and current revocation', () => fixture(async (store, app) => {
  const { project, thread } = await conversation(store);
  const otherThread = await store.createResource(admin, resource('thread', 'Other thread', project.id));
  const privateScope = await conversation(store);
  const foreignScope = await conversation(store, foreign);
  const requestId = 'recovery?& request/请求';
  const accepted = await app.request('/api/runs', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.id, threadId: thread.id, requestId, input: 'Accepted work' }) });
  assert.equal(accepted.status, 202);
  const run = await accepted.json() as Run;
  const privateRun = (await store.createRun(admin, { projectId: privateScope.project.id, threadId: privateScope.thread.id, requestId: 'private-request', input: 'Private work', mode: 'discuss' })).run;
  const foreignRun = (await store.createRun(foreign, { projectId: foreignScope.project.id, threadId: foreignScope.thread.id, requestId, input: 'Foreign same request', mode: 'discuss' })).run;
  await store.issueToken(foreign, hashToken('run-list-foreign'), 'Foreign owner');
  const scoped: Principal = { ownerId: admin.ownerId, subjectId: 'phone', admin: false, projectIds: [project.id] };
  const scopedId = await store.issueScopedToken(admin, scoped, hashToken('run-list-phone'), 'Phone');
  const phoneHeaders = { authorization: 'Bearer run-list-phone' };
  const recover = async (threadId: string | undefined, key: string, auth = phoneHeaders) => {
    const query = new URLSearchParams({ requestId: key });
    if (threadId !== undefined) query.set('threadId', threadId);
    const response = await app.request(`/api/runs?${query}`, { headers: auth });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await recover(thread.id, requestId), [run]);
  assert.deepEqual(await recover(undefined, requestId), [run]);
  assert.deepEqual(await recover(thread.id, 'missing-request'), []);
  assert.deepEqual(await recover(otherThread.id, requestId), []);
  assert.deepEqual(await recover(undefined, privateRun.requestId), []);
  assert.deepEqual(await recover(privateScope.thread.id, privateRun.requestId), []);
  assert.deepEqual(await recover(undefined, requestId, { authorization: 'Bearer run-list-foreign' }), [foreignRun]);
  assert.deepEqual(await recover(thread.id, requestId, { authorization: 'Bearer run-list-foreign' }), []);
  const disabledThread = await store.updateResource(admin, thread.id, { enabled: false }, thread.revision);
  assert.deepEqual(await recover(thread.id, requestId), []);
  await store.updateResource(admin, thread.id, { enabled: true }, disabledThread.revision);
  const disabledProject = await store.updateResource(admin, project.id, { enabled: false }, project.revision);
  assert.deepEqual(await recover(undefined, requestId), []);
  await store.updateResource(admin, project.id, { enabled: true }, disabledProject.revision);
  assert.deepEqual(await recover(thread.id, requestId), [run]);
  await store.revokeToken(admin, scopedId);
  const revoked = await app.request(`/api/runs?${new URLSearchParams({ threadId: thread.id, requestId })}`, { headers: phoneHeaders });
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json() as { error: { code: string } }).error.code, 'UNAUTHORIZED');
}));

test('HTTP run-list validates optional IDs and rejects empty filters before listing', () => fixture(async (store, app) => {
  const { project, thread } = await conversation(store);
  const run = (await store.createRun(admin, { projectId: project.id, threadId: thread.id, requestId: 'valid', input: 'Work', mode: 'discuss' })).run;
  for (const query of ['', `threadId=${thread.id}`]) {
    const response = await app.request(`/api/runs${query ? `?${query}` : ''}`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [run]);
  }
  for (const query of ['requestId=', `requestId=${'x'.repeat(257)}`, 'threadId=', `threadId=${'x'.repeat(257)}&requestId=valid`]) {
    const response = await app.request(`/api/runs?${query}`, { headers });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { error: { code: string } }).error.code, 'INVALID_INPUT');
  }
}));
