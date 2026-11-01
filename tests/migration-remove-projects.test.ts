import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../src/infrastructure/postgres/migrations.js';
import { PostgresStore } from '../src/infrastructure/postgres/store.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required; integration tests never silently skip');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(databaseUrl).hostname), 'Migration tests require an isolated local PostgreSQL');
const pool = new Pool({ connectionString: databaseUrl });
const schema = `migrate_test_${randomUUID().replaceAll('-', '')}`;
const q = `"${schema}"`;
const owner = 'owner-1';
const time = '2026-10-01T00:00:00.000Z';
const resource = (id: string, kind: string, parentId: string | null, config: Record<string, unknown> = {}) =>
  ({ id, ownerId: owner, kind, name: id, ...(parentId ? { parentId } : {}), enabled: true, config, capabilities: [], revision: 1, createdAt: time, updatedAt: time });

// The database exactly as migrations 001-003 leave it, filled with project-era data.
before(async () => {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public; CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await pool.query(`CREATE SCHEMA ${q}; CREATE TABLE ${q}.migrations(version integer PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const [index, file] of ['001-initial.sql', '002-embedding-chunks.sql', '003-social-media.sql'].entries()) {
    const sql = (await readFile(new URL(`../src/infrastructure/postgres/${file}`, import.meta.url), 'utf8')).replaceAll('__SCHEMA__', q);
    await pool.query(sql);
    await pool.query(`INSERT INTO ${q}.migrations(version,digest) VALUES($1,$2)`, [index + 1, createHash('sha256').update(sql).digest('hex')]);
  }
  const put = (r: ReturnType<typeof resource>) => pool.query(`INSERT INTO ${q}.resources(id,owner_id,kind,parent_id,data) VALUES($1,$2,$3,$4,$5)`, [r.id, owner, r.kind, r.parentId ?? null, r]);
  await put(resource('project-a', 'project', null));
  await put(resource('project-b', 'project', null));
  await put(resource('thread-a', 'thread', 'project-a'));
  await put(resource('thread-b', 'thread', 'project-b'));
  await put(resource('source-1', 'source', 'project-a', { projectId: 'project-a', nativeTargetId: 'w1:p1' }));
  await put(resource('workspace-1', 'workspace', 'project-a', { sourceId: 'source-1', nativeTargetId: 'w1:p1' }));
  await put(resource('connection-1', 'social', null, { platform: 'telegram' }));
  await put(resource('route-1', 'social', 'project-a', { connectionId: 'connection-1', senderId: 's', chatId: 'c', threadId: 'thread-a' }));
  await pool.query(`INSERT INTO ${q}.social_routes(id,owner_id,connection_id,sender_id,chat_id,project_id,thread_id,grant_subject_id) VALUES('route-1',$1,'connection-1','s','c','project-a','thread-a','admin')`, [owner]);
  await pool.query(`INSERT INTO ${q}.tokens(id,hash,principal,label) VALUES('token-1',$1,$2,'native')`, ['a'.repeat(64), { ownerId: owner, subjectId: 'source-1', admin: false, projectIds: ['project-a', 'project-b'] }]);
  await pool.query(`INSERT INTO ${q}.bindings(id,owner_id,source_id,project_id,thread_id,agent,native_session_id,gateway_session_id,data) VALUES('binding-1',$1,'source-1','project-a','thread-a','pi','native-1','gateway-1',$2)`, [owner, { id: 'binding-1', ownerId: owner, sourceId: 'source-1', projectId: 'project-a', threadId: 'thread-a', agent: 'pi', nativeSessionId: 'native-1', gatewaySessionId: 'gateway-1', createdAt: time }]);
  await pool.query(`INSERT INTO ${q}.context(id,owner_id,project_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint) VALUES('context-1',$1,'project-a','thread-a','binding-1','archive-1',0,'interview preparation notes',$2,'f1')`, [owner, { id: 'context-1', ownerId: owner, projectId: 'project-a', threadId: 'thread-a', sourceId: 'source-1', nativeSessionId: 'native-1', archiveId: 'archive-1', role: 'user', text: 'interview preparation notes', occurredAt: time, cut: false, metadata: {} }]);
  await pool.query(`INSERT INTO ${q}.cursors(owner_id,subject_id,consumer,project_id,sequence) VALUES($1,'source-1','pi-1','project-a',9),($1,'source-1','pi-1','project-b',4)`, [owner]);
  await pool.query(`INSERT INTO ${q}.runs(id,owner_id,project_id,thread_id,request_id,state,fingerprint,data,principal) VALUES('run-1',$1,'project-a','thread-a','req-1','completed','f',$2,$3)`, [owner, { id: 'run-1', projectId: 'project-a', threadId: 'thread-a' }, { ownerId: owner, subjectId: 'x', admin: false, projectIds: ['project-a'] }]);
  await pool.query(`INSERT INTO ${q}.attachments(id,owner_id,project_id,thread_id,data) VALUES('att-1',$1,'project-a','thread-a',$2)`, [owner, { id: 'att-1', projectId: 'project-a', threadId: 'thread-a' }]);
  await migrate(pool, { schema });
});
after(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${q} CASCADE`); await pool.end(); });

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0] as T;

test('projects disappear and their children keep a valid place in the tree', async () => {
  assert.equal((await pool.query(`SELECT 1 FROM ${q}.resources WHERE kind='project'`)).rowCount, 0);
  const rows = Object.fromEntries((await pool.query<{ id: string; parent_id: string | null; data: { parentId?: string; config: Record<string, unknown> } }>(`SELECT id,parent_id,data FROM ${q}.resources`)).rows.map(row => [row.id, row]));
  assert.equal(rows['thread-a']!.parent_id, null);
  assert.equal(rows['thread-a']!.data.parentId, undefined);
  assert.equal(rows['source-1']!.parent_id, null);
  assert.equal(rows['source-1']!.data.config.projectId, undefined);
  assert.equal(rows['source-1']!.data.config.nativeTargetId, 'w1:p1');
  assert.equal(rows['workspace-1']!.parent_id, 'source-1');
  assert.equal(rows['workspace-1']!.data.parentId, 'source-1');
  assert.equal(rows['route-1']!.parent_id, 'connection-1');
  assert.equal(rows['route-1']!.data.parentId, 'connection-1');
});

test('no table keeps a project column and bindings can exist without a source', async () => {
  const columns = await pool.query(`SELECT table_name FROM information_schema.columns WHERE table_schema=$1 AND column_name='project_id'`, [schema]);
  assert.deepEqual(columns.rows, []);
  const nullable = await one<{ is_nullable: string }>(`SELECT is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name='bindings' AND column_name='source_id'`, [schema]);
  assert.equal(nullable.is_nullable, 'YES');
  assert.ok(await one(`SELECT sync_signature FROM ${q}.bindings WHERE id='binding-1'`) !== undefined);
});

test('a consumer keeps the earliest cursor it held in any project', async () => {
  const rows = (await pool.query<{ sequence: string }>(`SELECT sequence FROM ${q}.cursors WHERE owner_id=$1 AND subject_id='source-1' AND consumer='pi-1'`, [owner])).rows;
  assert.deepEqual(rows.map(row => Number(row.sequence)), [4]);
});

test('stored principals and documents lose project grants but keep their facts', async () => {
  assert.deepEqual((await one<{ principal: object }>(`SELECT principal FROM ${q}.tokens WHERE id='token-1'`)).principal, { ownerId: owner, subjectId: 'source-1', admin: false });
  const run = await one<{ data: Record<string, unknown>; principal: Record<string, unknown> }>(`SELECT data,principal FROM ${q}.runs WHERE id='run-1'`);
  assert.equal(run.data.projectId, undefined); assert.equal(run.principal.projectIds, undefined); assert.equal(run.data.threadId, 'thread-a');
  assert.equal((await one<{ data: Record<string, unknown> }>(`SELECT data FROM ${q}.attachments WHERE id='att-1'`)).data.projectId, undefined);
  assert.equal((await one<{ data: Record<string, unknown> }>(`SELECT data FROM ${q}.bindings WHERE id='binding-1'`)).data.projectId, undefined);
});

test('evidence written in the project era is still found and shown without its project', async () => {
  const store = new PostgresStore(pool, { schema });
  const admin = { ownerId: owner, subjectId: 'admin', admin: true };
  const hits = await store.searchLexical(admin, 'interview', 5);
  assert.equal(hits.length, 1);
  assert.equal('projectId' in hits[0]!.item, false);
  assert.equal((await store.listContext(admin, 0, 10)).items.length, 1);
});

test('migrating again changes nothing', async () => {
  const count = async () => Number((await one<{ n: string }>(`SELECT count(*) AS n FROM ${q}.migrations`)).n);
  const before = await count();
  await migrate(pool, { schema });
  assert.equal(await count(), before);
});
