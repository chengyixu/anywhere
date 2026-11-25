import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { EMBEDDING_INDEX_VERSION } from '../src/infrastructure/embeddings/index-version.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { PostgresStore } from '../src/infrastructure/postgres/store.js';
import { migrate } from '../src/infrastructure/postgres/migrations.js';
import type { ContextItem, Principal, ResourceInput } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required');
const parsed = new URL(databaseUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)); assert.match(parsed.pathname, /test/);
const pool = new Pool({ connectionString: databaseUrl });
const schema = `embedding_test_${randomUUID().replaceAll('-', '')}`;
const store = new PostgresStore(pool, { schema });
const admin: Principal = { ownerId: 'embedding-owner', subjectId: 'admin', admin: true };
const input = (kind: ResourceInput['kind'], name: string): ResourceInput => ({ kind, name, enabled: true, config: {}, capabilities: [] });
const reader: Principal = { ...admin, subjectId: 'reader', admin: false };
const code = (value: string) => (error: unknown) => error instanceof AppError && error.code === value;

before(async () => { await migrate(pool, { schema }); });
after(async () => { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await pool.end(); });
async function ingest(owner: Principal, sessionId: string) {
  await store.ingestSessions(owner, [{ agent: 'pi', id: sessionId, signature: 'v1' }]);
  const binding = (await store.listBindings(owner)).find(candidate => candidate.gatewaySessionId === sessionId);
  assert.ok(binding, 'Ingestion binds every listed session');
  return binding;
}
async function threadItems(owner: Principal, threadId: string): Promise<ContextItem[]> {
  const ids = (await pool.query<{ id: string }>(`SELECT id FROM "${schema}".context WHERE thread_id=$1 ORDER BY sequence`, [threadId])).rows.map(row => row.id);
  return Promise.all(ids.map(async contextId => (await store.fetchContext(owner, contextId, 0))[0]!));
}
async function evidence(texts: string[], owner = admin) {
  const binding = await ingest(owner, randomUUID());
  await store.projectExchange({ binding, exchange: { archiveId: randomUUID(), agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-15T00:00:00.000Z', input: [], output: [], cut: false, metadata: {} }, parts: texts.map((text, ordinal) => ({ role: 'user', text, ordinal })) });
  return { threadId: binding.threadId, binding, items: await threadItems(owner, binding.threadId) };
}

test('migration installs 768-dim HNSW and chunk digest indexes and vector search still finds minority-owner hits past 256 foreign vectors', async t => {
  const idx = await pool.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname IN ('embedding_chunks_model_digest_idx','embedding_vectors_768_hnsw_idx') ORDER BY indexname`,
    [schema],
  );
  assert.deepEqual(idx.rows.map(r => r.indexname), ['embedding_chunks_model_digest_idx', 'embedding_vectors_768_hnsw_idx']);

  // Seed 300 closer distinct 768-dim vectors for a foreign owner and 1 vector for a minority owner;
  // bounded HNSW lookup must still expand/fallback so the minority owner finds its own hit.
  const minority: Principal = { ownerId: 'minority-owner', subjectId: 'reader', admin: false };
  const minorityAdmin: Principal = { ...minority, admin: true };
  const majorityAdmin: Principal = { ownerId: 'majority-owner', subjectId: 'admin', admin: true };
  const maj = await evidence([], majorityAdmin);
  const min = await evidence(['minority-needle'], minorityAdmin);
  t.after(async () => {
    await pool.query(`DELETE FROM "${schema}".context WHERE thread_id IN ($1,$2)`, [maj.threadId, min.threadId]);
  });
  await pool.query(`INSERT INTO "${schema}".context(id,owner_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint)
    SELECT 'maj-'||n,$1,$2,$3,'hnsw-majority',n,'majority '||n,
      jsonb_build_object('id','maj-'||n,'ownerId',$1::text,'threadId',$2::text,'nativeSessionId',$4::text,'archiveId','hnsw-majority','role','user','text','majority '||n,'occurredAt','2026-10-15T00:00:00.000Z','cut',false,'metadata','{}'::jsonb),
      'maj-fp-'||n
    FROM generate_series(1,300) n`,
  [majorityAdmin.ownerId, maj.threadId, maj.binding.id, maj.binding.nativeSessionId]);
  await pool.query(`INSERT INTO "${schema}".embedding_indexes(context_id,model,index_version,dimensions,source_digest,source_fingerprint,source_characters,chunk_count)
    SELECT id,'hnsw-768',$2,768,md5(text),fingerprint,length(text),1 FROM "${schema}".context WHERE thread_id=$1`,
  [maj.threadId, EMBEDDING_INDEX_VERSION]);
  await pool.query(`INSERT INTO "${schema}".embedding_vectors(model,digest,dimensions,value)
    SELECT 'hnsw-768',md5(v::text),768,v FROM generate_series(1,300) n
    CROSS JOIN LATERAL (SELECT ('[1,'||(n::float/100000.0)::text||repeat(',0',766)||']')::vector AS v) x
    ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO "${schema}".embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,digest)
    SELECT 'maj-'||n,'hnsw-768',0,0,10,768,md5(('[1,'||(n::float/100000.0)::text||repeat(',0',766)||']')::vector::text)
    FROM generate_series(1,300) n`);
  const minVec = [0, 1, ...Array<number>(766).fill(0)];
  await store.saveEmbeddingChunks(min.items[0]!.id, 'hnsw-768', [{ ordinal: 0, start: 0, end: 15, vector: minVec }]);

  const query = [1, ...Array<number>(767).fill(0)];
  const hits = await store.searchVector(minority, query, 'hnsw-768', 4);
  assert.deepEqual(hits.map(h => h.item.id), [min.items[0]!.id]);
  // Maximum supported limit (50) must keep hnsw.ef_search within pgvector's 1..1000 bound.
  const maxLimitHits = await store.searchVector(majorityAdmin, query, 'hnsw-768', 50);
  assert.equal(maxLimitHits.length, 50);
});

test('vector ranking materializes scalar scores and fetches wide parent payloads only after its limit', async t => {
  const { threadId, binding } = await evidence([]);
  t.after(async () => {
    await pool.query(`DELETE FROM "${schema}".context WHERE thread_id=$1`,[threadId]);
    await pool.query(`ALTER TABLE "${schema}".context ALTER COLUMN data SET STORAGE EXTENDED`);
  });
  await pool.query(`ALTER TABLE "${schema}".context ALTER COLUMN data SET STORAGE EXTERNAL`);
  await pool.query(`INSERT INTO "${schema}".context(id,owner_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint)
    SELECT $2||'-'||n,$1,$2,$3,'vector-performance',n,repeat('evidence ',4096),
      jsonb_build_object('id',$2||'-'||n,'ownerId',$1::text,'threadId',$2::text,
        'nativeSessionId',$4::text,'archiveId','vector-performance','role','user',
        'text',repeat('evidence ',4096),'occurredAt','2026-10-15T00:00:00.000Z','cut',false,
        'metadata',jsonb_build_object('wide',repeat(md5(n::text),2048))),'source-'||n
    FROM generate_series(1,128) n`,
  [admin.ownerId,threadId,binding.id,binding.nativeSessionId]);
  await pool.query(`INSERT INTO "${schema}".embedding_indexes(context_id,model,index_version,dimensions,source_digest,source_fingerprint,source_characters,chunk_count)
    SELECT id,'performance',$2,768,md5(text),fingerprint,length(text),16 FROM "${schema}".context WHERE thread_id=$1`, [threadId,EMBEDDING_INDEX_VERSION]);
  // 2,048 chunks share two vectors, as in production where ~98% of chunks repeat boilerplate; each distinct vector is stored once.
  await pool.query(`INSERT INTO "${schema}".embedding_vectors(model,digest,dimensions,value)
    SELECT 'performance',md5(v::text),768,v FROM (VALUES (('[1,0'||repeat(',0',766)||']')::vector),(('[0,1'||repeat(',0',766)||']')::vector)) x(v)`);
  await pool.query(`INSERT INTO "${schema}".embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,digest)
    SELECT $1||'-'||n,'performance',ordinal,ordinal*2304,(ordinal+1)*2304,768,md5(v::text)
    FROM generate_series(1,128) n CROSS JOIN generate_series(0,15) ordinal
    CROSS JOIN LATERAL (SELECT ('['||CASE WHEN n=2 OR (n=1 AND ordinal=15) THEN '1,0' ELSE '0,1' END||repeat(',0',766)||']')::vector AS v) x`, [threadId]);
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
    const hits = await new PostgresStore(observed,{schema}).searchVector(reader,query,'performance',8);
    assert.deepEqual(hits.map(hit => hit.item.id),[2,1,128,127,126,125,124,123].map(n => `${threadId}-${n}`), 'Every chunk participates; a best final chunk and newest-parent ties retain exact ranking');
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
    assert.equal(scores?.['Actual Rows'],2,'Score each distinct vector once, not every chunk that repeats it');
    assert.ok(producers.some(node => node['Actual Rows'] === 128 && node !== scores),'Chunks collapse to their parent (128 parents, best score each) before the guards and the wide context join');
    assert.ok(!producers.some(node => node['Actual Rows'] === 2048),'No materialized step carries one row per chunk');
    const ranked = producers.find(node => node['Subplan Name'] === 'CTE ranked');
    assert.equal(ranked?.['Actual Rows'],8,'Apply the parent limit before any materialized payload fetch');
    assert.ok(!producers.some(node => node['Subplan Name'] === 'CTE hits' && nodes(node).some(child => child['Node Type'] === 'Limit')), 'No per-chunk limit may discard chunks before parent collapse');
    t.diagnostic(JSON.stringify({ chunks:scores?.['Actual Rows'],scoreWidth:scores?.['Plan Width'],tempWritten:plan['Temp Written Blocks'],parents:ranked?.['Actual Rows'] }));
  } finally { await observed.end(); }
});

test('identical chunk vectors are stored once and survive other chunks being replaced', async () => {
  const { items } = await evidence(['first twin','second twin']);
  const chunk = (item: ContextItem) => [{ ordinal: 0, start: 0, end: item.text.length, vector: [0.6, 0.8] }];
  await store.saveEmbeddingChunks(items[0]!.id,'twins',chunk(items[0]!));
  await store.saveEmbeddingChunks(items[1]!.id,'twins',chunk(items[1]!));
  await store.saveEmbeddingChunks(items[0]!.id,'twins',[{ ordinal: 0, start: 0, end: items[0]!.text.length, vector: [0.8, 0.6] }]);
  assert.equal((await pool.query(`SELECT 1 FROM "${schema}".embedding_vectors WHERE model='twins' AND digest IN (SELECT digest FROM "${schema}".embedding_chunks WHERE model='twins')`)).rowCount,2);
  const hits = await store.searchVector(reader,[0.6,0.8],'twins',2);
  assert.deepEqual(hits.map(hit => hit.item.id),[items[1]!.id,items[0]!.id]);
  assert.ok(hits[0]!.score > 0.999999 && hits[1]!.score < hits[0]!.score);
});

test('vector eligibility guards exclude stale chunks, their legacy scalars, disabled threads and other owners before exact parent ranking', async () => {
  const {items} = await evidence(['legacy current','chunk current','old preprocessing','old fingerprint','different dimension','other model']);
  await store.saveEmbedding(items[0]!.id,'eligibility',[0,1]);
  for (const index of [1,2,3]) await store.saveEmbeddingChunks(items[index]!.id,'eligibility',[{ordinal:0,start:0,end:items[index]!.text.length,vector:[1,0]}]);
  await store.saveEmbeddingChunks(items[4]!.id,'eligibility',[{ordinal:0,start:0,end:items[4]!.text.length,vector:[1,0,0]}]);
  await store.saveEmbeddingChunks(items[5]!.id,'another-model',[{ordinal:0,start:0,end:items[5]!.text.length,vector:[1,0]}]);
  await pool.query(`UPDATE "${schema}".embedding_indexes SET index_version='obsolete' WHERE context_id=$1`,[items[2]!.id]);
  await pool.query(`UPDATE "${schema}".embedding_indexes SET source_fingerprint='stale' WHERE context_id=$1`,[items[3]!.id]);
  // A scalar must remain suppressed by ANY same-model index, including stale or wrong-dimension indexes.
  await pool.query(`INSERT INTO "${schema}".embeddings(context_id,model,dimensions,value)
    SELECT unnest($1::text[]),'eligibility',2,'[1,0]'::vector`,[[items[2]!.id,items[3]!.id,items[4]!.id]]);
  const disabled = await evidence(['disabled thread']);
  await store.saveEmbeddingChunks(disabled.items[0]!.id,'eligibility',[{ordinal:0,start:0,end:15,vector:[1,0]}]);
  await store.updateResource(admin,disabled.threadId,{enabled:false},(await store.getResource(admin,disabled.threadId)).revision);
  const foreign = await evidence(['foreign owner'],{...admin,ownerId:'eligibility-foreign'});
  await store.saveEmbeddingChunks(foreign.items[0]!.id,'eligibility',[{ordinal:0,start:0,end:13,vector:[1,0]}]);
  const hits = await store.searchVector(reader,[1,0],'eligibility',2);
  assert.deepEqual(hits.map(hit=>hit.item.id),[items[1]!.id,items[0]!.id]);
  assert.deepEqual(hits.map(hit=>hit.score),[1,0]);
  assert.deepEqual((await store.searchVector(reader,[1,0],'eligibility',1)).map(hit=>hit.item.id),[items[1]!.id]);
});

test('chunk hits collapse to parents before the limit and scope model, dimension and owner first', async () => {
  assert.equal(typeof store.saveEmbeddingChunks, 'function');
  const { items } = await evidence(['甲😀abc tail', 'second parent', 'wrong dimension', 'wrong model']);
  await store.saveEmbeddingChunks(items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 7, vector: [1, 0] }, { ordinal: 1, start: 5, end: 10, vector: [0.99, 0.01] }]);
  await store.saveEmbeddingChunks(items[1]!.id, 'configured', [{ ordinal: 0, start: 0, end: 13, vector: [0.8, 0.2] }]);
  await store.saveEmbeddingChunks(items[2]!.id, 'configured', [{ ordinal: 0, start: 0, end: 15, vector: [1, 0, 0] }]);
  await store.saveEmbeddingChunks(items[3]!.id, 'other-model', [{ ordinal: 0, start: 0, end: 11, vector: [1, 0] }]);
  const foreignOwner: Principal = { ...admin, ownerId: 'foreign-owner' };
  const foreign = await evidence(['foreign'], foreignOwner);
  await store.saveEmbeddingChunks(foreign.items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 7, vector: [1, 0, 0] }]);
  const hits = await store.searchVector(reader, [1, 0], 'configured', 2);
  assert.deepEqual(hits.map(hit => hit.item.id), items.slice(0, 2).map(item => item.id));
  assert.deepEqual((await store.searchVector(foreignOwner, [1, 0, 0], 'configured', 5)).map(hit => hit.item.id), [foreign.items[0]!.id], 'Another owner reaches only its own vectors');
  assert.ok(!(await store.searchVector(reader, [1, 0, 0], 'configured', 5)).some(hit => hit.item.id === foreign.items[0]!.id));
  const rows = (await pool.query(`SELECT source_digest,source_characters,index_version FROM "${schema}".embedding_indexes WHERE context_id=$1`, [items[0]!.id])).rows;
  assert.equal(rows[0].source_digest, createHash('sha256').update(items[0]!.text).digest('hex')); assert.equal(rows[0].source_characters, 10); assert.match(rows[0].index_version, /ctx2048/);
  await assert.rejects(store.saveEmbeddingChunks(items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 5, vector: [1, 0] }]), code('INVALID_EMBEDDING_CHUNKS'));
  await assert.rejects(store.saveEmbeddingChunks(items[0]!.id, 'configured', [{ ordinal: 0, start: 0, end: 10, vector: [NaN, 0] }]), code('INVALID_VECTOR'));
  assert.equal((await store.searchVector(reader, [1, 0], 'configured', 2)).length, 2, 'invalid replacement leaves prior chunks intact');
});

test('model-aware pending reindexes old scalars, failures back off independently, status and requeue are owner scoped', async () => {
  assert.equal(typeof store.failEmbedding, 'function');
  // Clear prior test jobs so this test has an isolated FIFO queue.
  await pool.query(`DELETE FROM "${schema}".embedding_jobs`);
  const owner: Principal = { ...admin, ownerId: 'embedding-status-owner' };
  const { items } = await evidence(['old bad', 'good tail'], owner);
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
  assert.deepEqual(await store.embeddingStatus(owner, 'configured'), { model: 'configured', total: 2, indexed: 1, pending: 0, failed: 1 });
  assert.deepEqual(await store.embeddingStatus({ ...owner, ownerId: 'outsider' }, 'configured'), { model: 'configured', total: 0, indexed: 0, pending: 0, failed: 0 });
  assert.equal(await store.requeueEmbeddings({ ...owner, ownerId: 'outsider' }, 'configured'), 0, 'Another owner requeues nothing of this owner');
  assert.equal((await store.embeddingStatus(owner, 'configured')).indexed, 1);
  assert.equal(await store.requeueEmbeddings(owner, 'configured'), 2);
  assert.deepEqual(await store.embeddingStatus(owner, 'configured'), { model: 'configured', total: 2, indexed: 0, pending: 2, failed: 0 });
  assert.deepEqual(await store.embeddingStatus(reader, 'configured').then(status => status.model), 'configured');
  const jobs = (await pool.query(`SELECT attempts,next_attempt_at<=now() AS due FROM "${schema}".embedding_jobs WHERE context_id=ANY($1)`, [items.map(item => item.id)])).rows;
  assert.ok(jobs.every(job => job.attempts === 0 && job.due));
});

test('stale preprocessing chunks requeue under the same backend model and source provenance enriches old replay once', async () => {
  const binding = await ingest(admin, randomUUID());
  const exchange = { archiveId: randomUUID(), agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-15T00:00:00.000Z', input: [], output: [], cut: false, metadata: {} };
  const plain = { role: 'tool' as const, text: 'source tail', ordinal: 0 };
  await store.projectExchange({ binding, exchange, parts: [plain] });
  const context = (await threadItems(admin, binding.threadId))[0]!;
  await store.saveEmbeddingChunks(context.id, 'provenance', [{ ordinal: 0, start: 0, end: 11, vector: [1, 0] }]);
  await pool.query(`UPDATE "${schema}".embedding_indexes SET index_version='old-preprocessing' WHERE context_id=$1`, [context.id]);
  assert.equal((await store.searchVector(admin, [1, 0], 'provenance', 5)).length, 0);
  assert.ok((await store.pendingEmbeddings(100, 'provenance')).some(item => item.id === context.id));
  await store.saveEmbeddingChunks(context.id, 'provenance', [{ ordinal: 0, start: 0, end: 11, vector: [1, 0] }]);
  assert.equal(await store.projectExchange({ binding, exchange, parts: [{ ...plain, kind: 'tool_result', name: 'read', cut: 5 }] }), 0);
  const enriched = (await store.fetchContext(admin, context.id, 0))[0]!;
  assert.deepEqual(enriched.metadata.archivePart, { kind: 'tool_result', name: 'read', cut: 5 }); assert.equal(enriched.cut, true);
  assert.ok((await store.pendingEmbeddings(100, 'provenance')).some(item => item.id === context.id), 'provenance digest changes invalidate old chunk completion');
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
    // Legacy project-shaped data that migration 4 must fold into owner-wide memory.
    const legacy = (resourceId: string, kind: string, parentId: string | null) => pool.query(`INSERT INTO ${quoted}.resources(id,owner_id,kind,parent_id,data) VALUES($1,'legacy-owner',$2,$3,$4)`, [resourceId, kind, parentId, { id: resourceId, ownerId: 'legacy-owner', kind, name: resourceId, ...(parentId ? { parentId } : {}), enabled: true, config: kind === 'source' ? { projectId: 'legacy-project-a' } : {}, capabilities: [], revision: 1 }]);
    await legacy('legacy-project-a', 'project', null); await legacy('legacy-project-b', 'project', null);
    await legacy('legacy-thread', 'thread', 'legacy-project-a'); await legacy('legacy-source', 'source', 'legacy-project-a');
    await pool.query(`INSERT INTO ${quoted}.tokens(id,hash,principal,label) VALUES('legacy-token',$1,$2,'legacy')`, ['c'.repeat(64), { ownerId: 'legacy-owner', subjectId: 'legacy-source', admin: false, projectIds: ['legacy-project-a'] }]);
    await pool.query(`INSERT INTO ${quoted}.cursors(owner_id,subject_id,consumer,project_id,sequence) VALUES('legacy-owner','legacy-source','desktop','legacy-project-a',9),('legacy-owner','legacy-source','desktop','legacy-project-b',4)`);
    await migrate(pool, { schema: upgrade }); await migrate(pool, { schema: upgrade });
    const folded = await pool.query(`SELECT id,kind,parent_id,data FROM ${quoted}.resources ORDER BY id`);
    assert.deepEqual(folded.rows.map(row => [row.id, row.parent_id, 'parentId' in row.data]), [['legacy-source', null, false], ['legacy-thread', null, false]], 'Projects disappear and what hung under them stands alone');
    assert.equal('projectId' in folded.rows[0].data.config, false);
    assert.equal('projectIds' in (await pool.query(`SELECT principal FROM ${quoted}.tokens`)).rows[0].principal, false);
    assert.deepEqual((await pool.query(`SELECT consumer,sequence::int AS sequence FROM ${quoted}.cursors`)).rows, [{ consumer: 'desktop', sequence: 4 }], 'A consumer keeps the earliest position it held, so nothing is skipped');
    const rows = (await pool.query(`SELECT version,digest FROM ${quoted}.migrations ORDER BY version`)).rows;
    assert.deepEqual(rows.map(row=>row.version),[1,2,3,4,5,6]); assert.equal(rows[0].digest, digest);
    await pool.query(`UPDATE ${quoted}.migrations SET digest='drift' WHERE version=2`);
    await assert.rejects(migrate(pool, { schema: upgrade }), /Migration 2 checksum differs/);
  } finally { await pool.query(`DROP SCHEMA IF EXISTS ${quoted} CASCADE`); }
});
