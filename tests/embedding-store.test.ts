import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { EMBEDDING_INDEX_VERSION } from '../src/infrastructure/embeddings/index-version.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { PostgresStore } from '../src/infrastructure/postgres/store.js';
import { migrate } from '../src/infrastructure/postgres/migrations.js';
import type { Principal, ResourceInput } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required');
const parsed = new URL(databaseUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)); assert.match(parsed.pathname, /test/);
const pool = new Pool({ connectionString: databaseUrl });
const schema = `embedding_test_${randomUUID().replaceAll('-', '')}`;
const store = new PostgresStore(pool, { schema });
const admin: Principal = { ownerId: 'embedding-owner', subjectId: 'admin', admin: true, projectIds: [] };
const input = (kind: ResourceInput['kind'], name: string, parentId?: string): ResourceInput => ({ kind, name, enabled: true, config: {}, capabilities: [], ...(parentId ? { parentId } : {}) });
const code = (value: string) => (error: unknown) => error instanceof AppError && error.code === value;

before(async () => { await migrate(pool, { schema }); });
after(async () => { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await pool.end(); });
async function evidence(texts: string[], owner = admin) {
  const project = await store.createResource(owner, input('project', randomUUID()));
  const thread = await store.createResource(owner, input('thread', 'thread', project.id));
  const source = await store.createResource(owner, input('source', 'source'));
  const binding = await store.createBinding(owner, { sourceId: source.id, projectId: project.id, threadId: thread.id, agent: 'pi', nativeSessionId: randomUUID() });
  await store.projectExchange({ binding, exchange: { archiveId: randomUUID(), agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-15T00:00:00.000Z', input: [], output: [], cut: false, metadata: {} }, parts: texts.map((text, ordinal) => ({ role: 'user', text, ordinal })) });
  return { project, binding, items: (await store.listContext(owner, project.id, 0, 100)).items };
}

test('vector ranking materializes scalar scores and fetches wide parent payloads only after its limit', async t => {
  const { project, binding } = await evidence([]);
  t.after(async () => {
    await pool.query(`DELETE FROM "${schema}".context WHERE project_id=$1`,[project.id]);
    await pool.query(`ALTER TABLE "${schema}".context ALTER COLUMN data SET STORAGE EXTENDED`);
  });
  await pool.query(`ALTER TABLE "${schema}".context ALTER COLUMN data SET STORAGE EXTERNAL`);
  await pool.query(`INSERT INTO "${schema}".context(id,owner_id,project_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint)
    SELECT $2||'-'||n,$1,$2,$3,$4,'vector-performance',n,repeat('evidence ',4096),
      jsonb_build_object('id',$2||'-'||n,'ownerId',$1::text,'projectId',$2::text,'threadId',$3::text,
        'sourceId',$5::text,'nativeSessionId',$6::text,'archiveId','vector-performance','role','user',
        'text',repeat('evidence ',4096),'occurredAt','2026-10-15T00:00:00.000Z','cut',false,
        'metadata',jsonb_build_object('wide',repeat(md5(n::text),2048))),'source-'||n
    FROM generate_series(1,128) n`,
  [admin.ownerId,project.id,binding.threadId,binding.id,binding.sourceId,binding.nativeSessionId]);
  await pool.query(`INSERT INTO "${schema}".embedding_indexes(context_id,model,index_version,dimensions,source_digest,source_fingerprint,source_characters,chunk_count)
    SELECT id,'performance',$2,768,md5(text),fingerprint,length(text),16 FROM "${schema}".context WHERE project_id=$1`, [project.id,EMBEDDING_INDEX_VERSION]);
  await pool.query(`INSERT INTO "${schema}".embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,value)
    SELECT $1||'-'||n,'performance',ordinal,ordinal*2304,(ordinal+1)*2304,768,
      ('['||CASE WHEN n=2 OR (n=1 AND ordinal=15) THEN '1,0' ELSE '0,1' END||repeat(',0',766)||']')::vector
    FROM generate_series(1,128) n CROSS JOIN generate_series(0,15) ordinal`, [project.id]);
  for (const relation of ['context','embedding_indexes','embedding_chunks','resources']) await pool.query(`ANALYZE "${schema}".${relation}`);

  const observed = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const client = await observed.connect();
    const run = client.query.bind(client);
    type Plan = { 'Node Type': string; 'Subplan Name'?: string; Output?: string[]; 'Actual Rows'?: number; 'Actual Loops'?: number;
      'Plan Width'?: number; 'Temp Written Blocks'?: number; Plans?: Plan[] };
    let plan: Plan | undefined;
    t.mock.method(client,'query',(sql: unknown,...args: unknown[]) => {
      if (typeof sql !== 'string' || !sql.includes('<=>')) return Reflect.apply(run,client,[sql,...args]);
      return (async () => {
        await run("SET LOCAL work_mem='4MB'");
        const explained = await run(`EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${sql}`,args[0] as unknown[]);
        plan = explained.rows[0]['QUERY PLAN'][0].Plan as Plan;
        return Reflect.apply(run,client,[sql,...args]);
      })();
    });
    client.release();
    const query = [1,...Array<number>(767).fill(0)];
    const hits = await new PostgresStore(observed,{schema}).searchVector({ ...admin,admin:false,projectIds:[project.id] },query,'performance',project.id,8);
    assert.deepEqual(hits.map(hit => hit.item.id),[2,1,128,127,126,125,124,123].map(n => `${project.id}-${n}`), 'Every chunk participates; a best final chunk and newest-parent ties retain exact ranking');
    assert.deepEqual(hits.map(hit => hit.score),[1,1,0,0,0,0,0,0]);
    assert.ok(hits.every(hit => hit.item.text === 'evidence '.repeat(4096) && hit.methods[0] === 'semantic'));
    assert.ok(plan,'Observe the real production query plan');
    const nodes = (node: Plan): Plan[] => [node,...(node.Plans??[]).flatMap(nodes)];
    const all = nodes(plan);
    const producers = all.filter(node => node['Subplan Name']?.startsWith('CTE '));
    assert.ok(producers.length > 0,'Observe materialized pre-ranking work');
    const outputs = (node: Plan): string[] => node.Output ?? (node.Plans??[]).flatMap(outputs);
    assert.ok(producers.every(node => !outputs(node).some(output => /^(?:\w+\.)?data$/.test(output))), 'Do not copy wide archived JSON into materialized ranking rows');
    assert.ok(producers.every(node => !outputs(node).some(output => /^(?:\w+\.)?value$/.test(output))), 'Compute scalar scores before materializing; do not spill 768-dimensional vectors');
    const scores = producers.find(node => outputs(node).some(output => output.includes('<=>')));
    assert.equal(scores?.['Actual Rows'],2048,'Score every eligible chunk before collapsing parents');
    const ranked = producers.find(node => node['Node Type'] === 'Limit');
    assert.equal(ranked?.['Actual Rows'],8,'Apply the parent limit before any materialized payload fetch');
    assert.ok(producers.every(node => !nodes(node).some(child => child['Node Type'] === 'Limit') || node === ranked), 'No candidate cap may discard chunks before exact parent ranking');
    t.diagnostic(JSON.stringify({ chunks:scores?.['Actual Rows'],scoreWidth:scores?.['Plan Width'],tempWritten:plan['Temp Written Blocks'],parents:ranked?.['Actual Rows'] }));
  } finally { await observed.end(); }
});

test('vector eligibility guards exclude stale chunks and their legacy scalars before exact parent ranking', async () => {
  const {project,items} = await evidence(['legacy current','chunk current','old preprocessing','old fingerprint','different dimension','other model']);
  await store.saveEmbedding(items[0]!.id,'eligibility',[0,1]);
  for (const index of [1,2,3]) await store.saveEmbeddingChunks(items[index]!.id,'eligibility',[{ordinal:0,start:0,end:items[index]!.text.length,vector:[1,0]}]);
  await store.saveEmbeddingChunks(items[4]!.id,'eligibility',[{ordinal:0,start:0,end:items[4]!.text.length,vector:[1,0,0]}]);
  await store.saveEmbeddingChunks(items[5]!.id,'another-model',[{ordinal:0,start:0,end:items[5]!.text.length,vector:[1,0]}]);
  await pool.query(`UPDATE "${schema}".embedding_indexes SET index_version='obsolete' WHERE context_id=$1`,[items[2]!.id]);
  await pool.query(`UPDATE "${schema}".embedding_indexes SET source_fingerprint='stale' WHERE context_id=$1`,[items[3]!.id]);
  // A scalar must remain suppressed by ANY same-model index, including stale or wrong-dimension indexes.
  await pool.query(`INSERT INTO "${schema}".embeddings(context_id,model,dimensions,value)
    SELECT unnest($1::text[]),'eligibility',2,'[1,0]'::vector`,[[items[2]!.id,items[3]!.id,items[4]!.id]]);
  const disabled = await evidence(['disabled project']);
  await store.saveEmbeddingChunks(disabled.items[0]!.id,'eligibility',[{ordinal:0,start:0,end:16,vector:[1,0]}]);
  await store.updateResource(admin,disabled.project.id,{enabled:false},disabled.project.revision);
  const denied = await evidence(['ungranted project']);
  await store.saveEmbeddingChunks(denied.items[0]!.id,'eligibility',[{ordinal:0,start:0,end:17,vector:[1,0]}]);
  const foreign = await evidence(['foreign owner'],{...admin,ownerId:'eligibility-foreign'});
  await store.saveEmbeddingChunks(foreign.items[0]!.id,'eligibility',[{ordinal:0,start:0,end:13,vector:[1,0]}]);
  const principal = {...admin,admin:false,projectIds:[project.id,disabled.project.id]};
  const hits = await store.searchVector(principal,[1,0],'eligibility',undefined,2);
  assert.deepEqual(hits.map(hit=>hit.item.id),[items[1]!.id,items[0]!.id]);
  assert.deepEqual(hits.map(hit=>hit.score),[1,0]);
  assert.deepEqual((await store.searchVector(principal,[1,0],'eligibility',project.id,1)).map(hit=>hit.item.id),[items[1]!.id]);
});

test('chunk hits collapse to parents before the limit and scope model, dimension, project and owner first', async () => {
  assert.equal(typeof store.saveEmbeddingChunks, 'function');
  const { project, items } = await evidence(['甲😀abc tail', 'second parent', 'wrong dimension', 'wrong model']);
  await store.saveEmbeddingChunks(items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 7, vector: [1, 0] }, { ordinal: 1, start: 5, end: 10, vector: [0.99, 0.01] }]);
  await store.saveEmbeddingChunks(items[1]!.id, 'configured', [{ ordinal: 0, start: 0, end: 13, vector: [0.8, 0.2] }]);
  await store.saveEmbeddingChunks(items[2]!.id, 'configured', [{ ordinal: 0, start: 0, end: 15, vector: [1, 0, 0] }]);
  await store.saveEmbeddingChunks(items[3]!.id, 'other-model', [{ ordinal: 0, start: 0, end: 11, vector: [1, 0] }]);
  const foreign = await evidence(['foreign'], { ...admin, ownerId: 'foreign-owner' });
  await store.saveEmbeddingChunks(foreign.items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 7, vector: [1, 0, 0] }]);
  const restricted = { ...admin, admin: false, projectIds: [project.id] };
  const hits = await store.searchVector(restricted, [1, 0], 'configured', undefined, 2);
  assert.deepEqual(hits.map(hit => hit.item.id), items.slice(0, 2).map(item => item.id));
  assert.equal((await store.searchVector({ ...restricted, projectIds: [] }, [1, 0], 'configured', undefined, 2)).length, 0);
  const rows = (await pool.query(`SELECT source_digest,source_characters,index_version FROM "${schema}".embedding_indexes WHERE context_id=$1`, [items[0]!.id])).rows;
  assert.equal(rows[0].source_digest, createHash('sha256').update(items[0]!.text).digest('hex')); assert.equal(rows[0].source_characters, 10); assert.match(rows[0].index_version, /ctx2048/);
  await assert.rejects(store.saveEmbeddingChunks(items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 5, vector: [1, 0] }]), code('INVALID_EMBEDDING_CHUNKS'));
  await assert.rejects(store.saveEmbeddingChunks(items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 10, vector: [NaN, 0] }]), code('INVALID_VECTOR'));
  assert.equal((await store.searchVector(restricted, [1, 0], 'configured', undefined, 2)).length, 2, 'invalid replacement leaves prior chunks intact');
});

test('model-aware pending reindexes old scalars, failures back off independently, status and requeue are scoped', async () => {
  assert.equal(typeof store.failEmbedding, 'function');
  // Clear prior test jobs so this test has an isolated FIFO queue.
  await pool.query(`DELETE FROM "${schema}".embedding_jobs`);
  const { project, items } = await evidence(['old bad', 'good tail']);
  await store.saveEmbedding(items[0]!.id, 'configured', [1, 0]);
  // This intentionally seeds a scalar from the configured marker with no chunk version.
  assert.ok((await store.pendingEmbeddings(100, 'configured')).some(item => item.id === items[0]!.id));
  await store.failEmbedding(items[0]!.id, 'embedding_context_exceeded');
  const failure = (await pool.query(`SELECT attempts,error_code,EXTRACT(EPOCH FROM(next_attempt_at-now()))::float AS delay FROM "${schema}".embedding_jobs WHERE context_id=$1`, [items[0]!.id])).rows[0];
  assert.equal(failure.attempts, 1); assert.equal(failure.error_code, 'embedding_context_exceeded'); assert.ok(failure.delay > 25 && failure.delay <= 30);
  await store.failEmbedding(items[0]!.id, 'embedding_context_exceeded');
  const retry = (await pool.query(`SELECT attempts,EXTRACT(EPOCH FROM(next_attempt_at-now()))::float AS delay FROM "${schema}".embedding_jobs WHERE context_id=$1`, [items[0]!.id])).rows[0];
  assert.equal(retry.attempts, 2); assert.ok(retry.delay > 55 && retry.delay <= 60);
  const pending = await store.pendingEmbeddings(100, 'configured');
  assert.ok(!pending.some(item => item.id === items[0]!.id)); assert.ok(pending.some(item => item.id === items[1]!.id));
  await store.saveEmbeddingChunks(items[1]!.id, 'configured', [{ ordinal: 0, start: 0, end: 9, vector: [1, 0] }]);
  assert.deepEqual(await store.embeddingStatus(admin, project.id, 'configured'), { model: 'configured', total: 2, indexed: 1, pending: 0, failed: 1 });
  await assert.rejects(store.requeueEmbeddings({ ...admin, ownerId: 'outsider' }, project.id, 'configured'), code('NOT_FOUND'));
  assert.equal(await store.requeueEmbeddings(admin, project.id, 'configured'), 2);
  assert.deepEqual(await store.embeddingStatus(admin, project.id, 'configured'), { model: 'configured', total: 2, indexed: 0, pending: 2, failed: 0 });
  const jobs = (await pool.query(`SELECT attempts,next_attempt_at<=now() AS due FROM "${schema}".embedding_jobs WHERE context_id=ANY($1)`, [items.map(item => item.id)])).rows;
  assert.ok(jobs.every(job => job.attempts === 0 && job.due));
});

test('stale preprocessing chunks requeue under the same backend model and source provenance enriches old replay once', async () => {
  const project = await store.createResource(admin, input('project', 'provenance'));
  const thread = await store.createResource(admin, input('thread', 'thread', project.id));
  const source = await store.createResource(admin, input('source', 'source'));
  const binding = await store.createBinding(admin, { sourceId: source.id, projectId: project.id, threadId: thread.id, agent: 'pi', nativeSessionId: randomUUID() });
  const exchange = { archiveId: randomUUID(), agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-15T00:00:00.000Z', input: [], output: [], cut: false, metadata: {} };
  const plain = { role: 'tool' as const, text: 'source tail', ordinal: 0 };
  await store.projectExchange({ binding, exchange, parts: [plain] });
  const context = (await store.listContext(admin, project.id, 0, 10)).items[0]!;
  await store.saveEmbeddingChunks(context.id, 'configured', [{ ordinal: 0, start: 0, end: 11, vector: [1, 0] }]);
  await pool.query(`UPDATE "${schema}".embedding_indexes SET index_version='old-preprocessing' WHERE context_id=$1`, [context.id]);
  assert.equal((await store.searchVector(admin, [1, 0], 'configured', project.id, 5)).length, 0);
  assert.ok((await store.pendingEmbeddings(100, 'configured')).some(item => item.id === context.id));
  await store.saveEmbeddingChunks(context.id, 'configured', [{ ordinal: 0, start: 0, end: 11, vector: [1, 0] }]);
  assert.equal(await store.projectExchange({ binding, exchange, parts: [{ ...plain, kind: 'tool_result', name: 'read', cut: 5 }] }), 0);
  const enriched = (await store.fetchContext(admin, context.id, 0))[0]!;
  assert.deepEqual(enriched.metadata.archivePart, { kind: 'tool_result', name: 'read', cut: 5 }); assert.equal(enriched.cut, true);
  assert.ok((await store.pendingEmbeddings(100, 'configured')).some(item => item.id === context.id), 'provenance digest changes invalidate old chunk completion');
  assert.equal(await store.projectExchange({ binding, exchange, parts: [{ ...plain, kind: 'tool_result', name: 'read', cut: 5 }] }), 0);
  await assert.rejects(store.projectExchange({ binding, exchange, parts: [{ ...plain, kind: 'tool_result', name: 'write', cut: 5 }] }), code('ARCHIVE_CONFLICT'));
});

test('numbered migration applies over an existing 001 schema, retains its digest and rejects checksum drift', async () => {
  const upgrade = `upgrade_test_${randomUUID().replaceAll('-', '')}`;
  const quoted = `"${upgrade}"`;
  const initial = (await readFile(new URL('../src/infrastructure/postgres/001-initial.sql', import.meta.url), 'utf8')).replaceAll('__SCHEMA__', quoted);
  const digest = createHash('sha256').update(initial).digest('hex');
  try {
    await pool.query(`CREATE SCHEMA ${quoted}; CREATE TABLE ${quoted}.migrations(version integer PRIMARY KEY,digest text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now());`);
    await pool.query(initial); await pool.query(`INSERT INTO ${quoted}.migrations(version,digest) VALUES(1,$1)`, [digest]);
    await migrate(pool, { schema: upgrade }); await migrate(pool, { schema: upgrade });
    const rows = (await pool.query(`SELECT version,digest FROM ${quoted}.migrations ORDER BY version`)).rows;
    assert.deepEqual(rows.map(row=>row.version),[1,2,3]); assert.equal(rows[0].digest, digest);
    await pool.query(`UPDATE ${quoted}.migrations SET digest='drift' WHERE version=2`);
    await assert.rejects(migrate(pool, { schema: upgrade }), /Migration 2 checksum differs/);
  } finally { await pool.query(`DROP SCHEMA IF EXISTS ${quoted} CASCADE`); }
});
