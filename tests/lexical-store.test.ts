import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal, Resource, SessionBinding } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';
import { PostgresStore, migrate } from '../src/infrastructure/postgres/store.js';
import { fullTextQuery } from '../src/infrastructure/postgres/lexical-query.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required; use scripts/with-test-db.sh');
const parsed = new URL(databaseUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), 'Lexical tests require isolated local PostgreSQL');
assert.match(parsed.pathname, /test/, 'Lexical tests require a test database');
const control = new Pool({ connectionString: databaseUrl, max: 1 });
const database = `lexical_test_${randomUUID().replaceAll('-', '')}`;
const target = new URL(databaseUrl);
target.pathname = `/${database}`;
const pool = new Pool({ connectionString: target.href, max: 1 });
const schema = 'lexical_test';
const store = new PostgresStore(pool, { schema });
const admin: Principal = { ownerId: 'lexical-owner', subjectId: 'admin', admin: true, projectIds: [] };
const foreign: Principal = { ...admin, ownerId: 'foreign-owner' };

before(async () => {
  // with-test-db.sh uses C locale, which gives Chinese no pg_trgm keys. Test Unicode search in its own disposable UTF-8 database.
  await control.query(`CREATE DATABASE "${database}" TEMPLATE template0 LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8'`);
  await migrate(pool, { schema });
  const trigrams = await pool.query('SELECT cardinality(show_trgm($1)) AS count', ['我的求职进度怎么样了']);
  assert.ok(trigrams.rows[0].count > 0, 'Chinese performance fixture requires Unicode-aware pg_trgm');
});
after(async () => {
  await pool.end();
  try { await control.query(`DROP DATABASE IF EXISTS "${database}"`); }
  finally { await control.end(); }
});

async function evidence(texts: string[], principal = admin): Promise<{ project: Resource; binding: SessionBinding; ids: string[] }> {
  const create = (kind: 'project' | 'thread' | 'source', parentId?: string) => store.createResource(principal, {
    kind, name: `Lexical ${kind}`, enabled: true, config: {}, capabilities: [], ...(parentId ? { parentId } : {}),
  });
  const project = await create('project');
  const thread = await create('thread', project.id);
  const source = await create('source');
  const binding = await store.createBinding(principal, {
    sourceId: source.id, projectId: project.id, threadId: thread.id, agent: 'pi', nativeSessionId: randomUUID(),
  });
  if (texts.length) await store.projectExchange({
    binding,
    exchange: { archiveId: 'lexical', agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-17T00:00:00.000Z', input: [], output: [], cut: false, metadata: {} },
    parts: texts.map((text, ordinal) => ({ text, ordinal, role: 'user' as const })),
  });
  const page = await store.listContext(principal, project.id, 0, 100);
  return { project, binding, ids: page.items.map(item => item.id) };
}
const scoped = (...projects: Resource[]): Principal => ({ ...admin, admin: false, projectIds: projects.map(project => project.id) });
const error = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;

type Plan = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Subplan Name'?: string; Output?: string[]; Plans?: Plan[] };
function nodes(plan: Plan): Plan[] { return [plan, ...(plan.Plans ?? []).flatMap(nodes)]; }

// Observe the real SQL and planner on the same pooled connection; no query results are fabricated.
async function observeSearch(t: TestContext, randomPageCost?: number) {
  const client = await pool.connect();
  const run = client.query.bind(client);
  const searches: { seqscan: string; plan: Plan; milliseconds: number }[] = [];
  const original = client.query;
  t.mock.method(client, 'query', (sql: unknown, ...args: unknown[]) => {
    if (typeof sql !== 'string' || !sql.includes('AS score') || !sql.includes('FROM context')) return Reflect.apply(original, client, [sql, ...args]);
    return (async () => {
      const values = args[0] as unknown[];
      if (randomPageCost !== undefined) await run("SELECT set_config('random_page_cost',$1,true)", [String(randomPageCost)]);
      const setting = await run('SHOW enable_seqscan');
      const explained = await run(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, values);
      const start = performance.now();
      try { return await run(sql, values); }
      finally { searches.push({ seqscan: setting.rows[0].enable_seqscan, plan: explained.rows[0]['QUERY PLAN'][0].Plan, milliseconds: performance.now() - start }); }
    })();
  });
  client.release();
  return searches;
}

test('negative bullet list keeps full-text tokenization positive without changing stored text or other search terms', async () => {
  const query='- 落户\n- 出勤\n- 两个公司的税务';
  const normalized=fullTextQuery(query);
  assert.equal(normalized,'落户 OR 出勤 OR 两个公司的税务');
  const { project, ids } = await evidence([query]);
  const lexemes=await pool.query(`SELECT websearch_to_tsquery('simple',$1)::text AS original,websearch_to_tsquery('simple',$2)::text AS normalized,search_document @@ websearch_to_tsquery('simple',$2) AS exact_text_match FROM "${schema}".context WHERE id=$3`,[query,normalized,ids[0]]);
  assert.equal(lexemes.rows[0].original,"!'落户' & !'出勤' & !'两个公司的税务'");
  assert.equal(lexemes.rows[0].normalized,"'落户' | '出勤' | '两个公司的税务'");
  assert.equal(lexemes.rows[0].exact_text_match,true);
  assert.deepEqual((await store.searchLexical(scoped(project),query,project.id,8)).map(hit=>hit.item.id),ids);
});

for (const example of [
  { name: 'full-text terms separated in the document', query: 'orbital budget', text: `orbital ${Array.from({ length: 200 }, (_,i) => `unrelated${i}`).join(' ')} budget`, branches: [true, false, false] },
  { name: 'trigram similarity without an exact substring', query: 'hello world', text: 'hello worlt', branches: [false, true, false] },
  { name: 'Chinese substring at the end of a long document', query: '我的求职进度怎么样了', text: `${'unrelated background '.repeat(5000)} 前缀我的求职进度怎么样了后缀`, branches: [false, false, true] },
]) {
  test(`lexical search retains ${example.name}`, async () => {
    const { project, ids } = await evidence([example.text]);
    const flags = await pool.query(`SELECT search_document @@ websearch_to_tsquery('simple',$1) AS fulltext,
      text % $1 AS trigram, strpos(lower(text),lower($1))>0 AS substring FROM "${schema}".context WHERE id=$2`, [example.query, ids[0]]);
    assert.deepEqual(Object.values(flags.rows[0]), example.branches, 'Fixture must exercise only the intended match branch');
    const hits = await store.searchLexical(scoped(project), example.query, project.id, 8);
    assert.deepEqual(hits.map(hit => hit.item.id), ids);
    assert.equal(hits[0]!.item.text, example.text);
    assert.deepEqual(hits[0]!.methods, ['lexical']);
    assert.ok(Number.isFinite(hits[0]!.score));
  });
}

test('lexical search filters owners, project grants and disabled projects before its limit', async () => {
  const text = `scopeprobe ${'unrelated material '.repeat(20)}`;
  const allowed = await evidence(Array<string>(51).fill(text));
  const denied = await evidence(Array<string>(60).fill('scopeprobe'));
  const disabled = await evidence(Array<string>(60).fill('scopeprobe'));
  await store.updateResource(admin, disabled.project.id, { enabled: false }, disabled.project.revision);
  await evidence(Array<string>(60).fill('scopeprobe'), foreign);
  const principal = scoped(allowed.project);
  const expected = allowed.ids.toReversed().slice(0, 2);
  for (const projectId of [undefined, allowed.project.id]) {
    const hits = await store.searchLexical(principal, 'scopeprobe', projectId, 2);
    assert.deepEqual(hits.map(hit => hit.item.id), expected, 'Higher-scoring inaccessible matches must not consume candidate slots');
    assert.ok(hits.every(hit => hit.item.ownerId === admin.ownerId && hit.item.projectId === allowed.project.id));
  }
  const maximum = await store.searchLexical(principal, 'scopeprobe', allowed.project.id, 50);
  assert.deepEqual(maximum.map(hit => hit.item.id), allowed.ids.toReversed().slice(0, 50));
  const adminScoped = await store.searchLexical(admin, 'scopeprobe', allowed.project.id, 1);
  assert.equal(adminScoped[0]?.item.id, allowed.ids.at(-1), 'Explicit project scope still applies for administrators');
  assert.deepEqual(await store.searchLexical(scoped(), 'scopeprobe', undefined, 2), []);
  const adminHits = await store.searchLexical(admin, 'scopeprobe', undefined, 1);
  assert.equal(adminHits[0]?.item.id, denied.ids.at(-1));
  assert.ok(Math.abs(adminHits[0]!.score - 1.1) < 0.000001, 'Keep ts_rank_cd + similarity scoring');
  await assert.rejects(store.searchLexical(principal, 'scopeprobe', denied.project.id, 1), error('FORBIDDEN'));
  await assert.rejects(store.searchLexical(admin, 'scopeprobe', disabled.project.id, 1), error('RESOURCE_DISABLED'));
});

test('lexical substring matching treats percent, underscore and backslash literally', async () => {
  const { project, ids } = await evidence([
    'literal percent % record', 'literal underscore _ record', 'literal slash \\ record',
    'literal combined \\%_ record', 'literal ordinary decoy record',
  ]);
  for (const [query, ordinals] of [
    ['%', [0, 3]], ['_', [1, 3]], ['\\', [2, 3]], ['\\%_', [3]],
  ] as const) {
    const hits = await store.searchLexical(scoped(project), query, project.id, 50);
    assert.deepEqual(hits.map(hit => hit.item.id).sort(), ordinals.map(ordinal => ids[ordinal]).sort(), `Literal query ${JSON.stringify(query)}`);
  }
});

test('lexical substring matching retains one- and two-character queries', async () => {
  const { project, ids } = await evidence(['前缀界面后缀', '前缀世界后缀', '没有匹配']);
  for (const [query, ordinals] of [['界', [0, 1]], ['界面', [0]]] as const) {
    const hits = await store.searchLexical(scoped(project), query, project.id, 8);
    assert.deepEqual(hits.map(hit => hit.item.id).sort(), ordinals.map(ordinal => ids[ordinal]).sort());
  }
});

test('lexical ranking fetches payloads only after all matching candidates are ranked', async t => {
  const { project, ids } = await evidence([
    ...Array<string>(60).fill(`${'unrelated background '.repeat(1000)} hello world`),
    'hello worlt', 'hello world', 'hello world', 'hello worlt', 'hello world', 'hello worlt',
  ]);
  const searches = await observeSearch(t);
  const hits = await store.searchLexical(scoped(project), 'hello world', project.id, 8);
  assert.deepEqual(hits.map(hit => hit.item.id), [64, 62, 61, 65, 63, 60, 59, 58].map(index => ids[index]), 'Rank all candidates by score and then sequence, without an earlier candidate window');
  assert.ok(hits.slice(0, 3).every(hit => Math.abs(hit.score - 1.1) < 0.000001));
  assert.ok(hits.slice(3, 6).every(hit => Math.abs(hit.score - 5 / 7) < 0.000001));
  assert.ok(hits[6]!.score < hits[5]!.score);
  assert.equal(hits[6]!.score, hits[7]!.score);
  const planNodes = nodes(searches[0]!.plan);
  const ranked = planNodes.find(node => node['Subplan Name']?.startsWith('CTE '));
  assert.ok(ranked, 'Ranked IDs must be materialized before payload fetch');
  assert.ok(!nodes(ranked).some(node => node.Output?.some(value => /\bc\.data\b/.test(value))), 'No context payload may enter the ranking plan');
  assert.ok(planNodes.some(node => node['Index Name'] === 'context_pkey'), 'Fetch only final payload IDs through their primary key');
});

for (const query of ['？', '%', '_', '\\', '\\%_']) {
  test(`symbol-only lexical query ${JSON.stringify(query)} skips document scoring while retaining literal matches`, async t => {
    const { project, ids } = await evidence([`first ${query} evidence`, 'ordinary decoy', `last ${query} evidence`]);
    const searches = await observeSearch(t);
    const hits = await store.searchLexical(scoped(project), query, project.id, 8);
    assert.deepEqual(hits.map(hit => hit.item.id), [ids[2], ids[0]]);
    assert.deepEqual(hits.map(hit => hit.score), [0, 0]);
    assert.ok(!nodes(searches[0]!.plan).some(node => node.Output?.some(value => /ts_rank_cd|similarity\(/.test(value))), 'No-key queries have constant zero scores');
  });
}

test('symbol-only lexical query preserves zero similarity-threshold behavior', async () => {
  const { project, ids } = await evidence(['first ？ evidence', 'ordinary decoy', 'last ？ evidence']);
  await pool.query("SET pg_trgm.similarity_threshold = 0");
  try {
    const hits = await store.searchLexical(scoped(project), '？', project.id, 8);
    assert.deepEqual(hits.map(hit => hit.item.id), ids.toReversed(), 'At threshold zero even a zero-similarity decoy matches the original operator');
    assert.deepEqual(hits.map(hit => hit.score), [0, 0, 0]);
  } finally { await pool.query('RESET pg_trgm.similarity_threshold'); }
});

test('lexical result limits stay bounded', async () => {
  for (const limit of [0, 51, 1.5, Number.NaN]) {
    await assert.rejects(store.searchLexical(admin, 'query', undefined, limit), error('INVALID_LIMIT'));
  }
});

test('lexical planner preference is local to its transaction on commit and rollback', async t => {
  const { project } = await evidence(['transactionprobe']);
  const searches = await observeSearch(t);
  const baseline = await pool.query('SHOW enable_seqscan');
  assert.equal(baseline.rows[0].enable_seqscan, 'on');
  await store.searchLexical(scoped(project), 'transactionprobe', project.id, 8);
  assert.equal(searches[0]?.seqscan, 'off', 'Lexical query must avoid the TOAST-blind sequential-scan cost estimate');
  assert.equal((await pool.query('SHOW enable_seqscan')).rows[0].enable_seqscan, 'on', 'Do not leak planner preference through the pool after commit');

  await pool.query(`UPDATE "${schema}".resources SET data=jsonb_set(data,'{enabled}','"invalid boolean"') WHERE id=$1`, [project.id]);
  await assert.rejects(store.searchLexical(scoped(project), 'transactionprobe', undefined, 8), (e: unknown) => (e as { code?: string }).code === '22P02');
  assert.equal(searches[1]?.seqscan, 'off');
  assert.equal((await pool.query('SHOW enable_seqscan')).rows[0].enable_seqscan, 'on', 'Do not leak planner preference through the pool after rollback');
  await pool.query(`UPDATE "${schema}".resources SET data=jsonb_set(data,'{enabled}','true') WHERE id=$1`, [project.id]);
  await pool.query('SET enable_seqscan = off');
  try {
    await store.searchLexical(scoped(project), 'no-match', project.id, 8);
    assert.equal((await pool.query('SHOW enable_seqscan')).rows[0].enable_seqscan, 'off', 'Restore the prior setting, not a hard-coded default');
  } finally { await pool.query('SET enable_seqscan = on'); }
});

test('long-text lexical query uses the existing search indexes instead of a context sequential scan', async t => {
  const { project, binding } = await evidence([]);
  // Keep long values outside the heap to reproduce the planner's TOAST I/O blind spot.
  // This changes storage only in this disposable fixture, not the application schema.
  await pool.query(`ALTER TABLE "${schema}".context ALTER COLUMN text SET STORAGE EXTERNAL, ALTER COLUMN data SET STORAGE EXTERNAL, ALTER COLUMN search_document SET STORAGE EXTERNAL`);
  await pool.query(`INSERT INTO "${schema}".context(id,owner_id,project_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint)
    SELECT 'long-'||n,$1,$2,$3,$4,'long-fixture',n,body,
      jsonb_build_object('id','long-'||n,'ownerId',$1::text,'projectId',$2::text,'threadId',$3::text,
        'sourceId',$5::text,'nativeSessionId',$6::text,'archiveId','long-fixture','role','user','text',body,
        'occurredAt','2026-10-17T00:00:00.000Z','cut',false,'metadata','{}'::jsonb),md5(body)
    FROM generate_series(1,25000) n
    CROSS JOIN LATERAL (SELECT repeat('unrelated archive background memory history notes ',256)||n::text||
      CASE WHEN n=25000 THEN ' 前缀我的求职进度怎么样了后缀' ELSE '' END AS body) fixture`,
  [admin.ownerId, project.id, binding.threadId, binding.id, binding.sourceId, binding.nativeSessionId]);
  await pool.query(`VACUUM (ANALYZE) "${schema}".context`);
  await pool.query(`ANALYZE "${schema}".resources`);
  // Deterministically exercise the planner cost crossover rather than rely on machine-specific timing or statistics.
  const searches = await observeSearch(t, 100);
  const hits = await store.searchLexical(scoped(project), '我的求职进度怎么样了', project.id, 8);
  assert.deepEqual(hits.map(hit => hit.item.id), ['long-25000']);
  const search = searches[0]!;
  const planNodes = nodes(search.plan);
  t.diagnostic(JSON.stringify({ seqscan: search.seqscan, milliseconds: search.milliseconds,
    scans: planNodes.filter(node => node['Relation Name'] === 'context' || node['Index Name']).map(node => ({ type: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'] })) }));
  assert.ok(!planNodes.some(node => node['Relation Name'] === 'context' && node['Node Type'] === 'Seq Scan'), 'Do not scan and decompress every archived context text');
  assert.ok(planNodes.some(node => node['Node Type'] === 'BitmapOr'), 'Use all three search branches through existing GIN indexes');
  assert.ok(planNodes.some(node => node['Index Name'] === 'context_search_document_idx'));
  assert.ok(planNodes.some(node => node['Index Name'] === 'context_text_idx'));
});
