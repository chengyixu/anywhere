import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal, SessionBinding } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';
import { PostgresStore, migrate } from '../src/infrastructure/postgres/store.js';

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
const admin: Principal = { ownerId: 'lexical-owner', subjectId: 'admin', admin: true };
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

async function evidence(texts: string[], principal = admin): Promise<{ threadId: string; binding: SessionBinding; ids: string[] }> {
  const sessionId = randomUUID();
  await store.ingestSessions(principal, [{ agent: 'pi', id: sessionId, title: 'Lexical thread', signature: 'v1' }]);
  const binding = (await store.listBindings(principal)).find(candidate => candidate.gatewaySessionId === sessionId)!;
  if (texts.length) await store.projectExchange({
    binding,
    exchange: { archiveId: 'lexical', agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-17T00:00:00.000Z', input: [], output: [], cut: false, metadata: {} },
    parts: texts.map((text, ordinal) => ({ text, ordinal, role: 'user' as const })),
  });
  const ids = (await pool.query<{ id: string }>(`SELECT id FROM "${schema}".context WHERE thread_id=$1 ORDER BY sequence`, [binding.threadId])).rows.map(row => row.id);
  return { threadId: binding.threadId, binding, ids };
}
// Any valid grant of the owner reads the owner's memory; it is not an administrator.
const reader: Principal = { ...admin, subjectId: 'reader', admin: false };
const error = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;

type Plan = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Subplan Name'?: string; Output?: string[]; Plans?: Plan[] };
function nodes(plan: Plan): Plan[] { return [plan, ...(plan.Plans ?? []).flatMap(nodes)]; }

// Observe the real SQL and planner on the same pooled connection; no query results are fabricated.
async function observeSearch(t: TestContext, randomPageCost?: number) {
  const client = await pool.connect();
  const run = client.query.bind(client);
  const searches: { sql: string; seqscan: string; plan: Plan; milliseconds: number }[] = [];
  const original = client.query;
  t.mock.method(client, 'query', (sql: unknown, ...args: unknown[]) => {
    if (typeof sql !== 'string' || !sql.includes('FROM context') || sql.startsWith('EXPLAIN')) return Reflect.apply(original, client, [sql, ...args]);
    return (async () => {
      const values = args[0] as unknown[];
      if (randomPageCost !== undefined) await run("SELECT set_config('random_page_cost',$1,true)", [String(randomPageCost)]);
      const setting = await run('SHOW enable_seqscan');
      const explained = await run(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, values);
      const start = performance.now();
      try { return await run(sql, values); }
      finally { searches.push({ sql, seqscan: setting.rows[0].enable_seqscan, plan: explained.rows[0]['QUERY PLAN'][0].Plan, milliseconds: performance.now() - start }); }
    })();
  });
  client.release();
  return searches;
}


test('a query copied from a negative bullet list matches the text it came from', async () => {
  const query = '- 落户\n- 出勤\n- 两个公司的税务';
  const { ids } = await evidence([query, '落户 only mentions one of the items']);
  const hits = await store.searchLexical(reader, query, 8);
  assert.deepEqual(hits.map(hit => hit.item.id), [ids[0]], 'CJK queries match as one literal substring, never as negated terms');
  assert.equal(hits[0]!.item.text, query, 'Stored text is untouched');
  assert.deepEqual(hits[0]!.methods, ['lexical']);
});

for (const example of [
  { name: 'full-text terms separated in the document', query: 'orbital budget', text: `orbital ${Array.from({ length: 200 }, (_,i) => `unrelated${i}`).join(' ')} budget`, branches: [true, false] },
  { name: 'Chinese substring at the end of a long document', query: '我的求职进度怎么样了', text: `${'unrelated background '.repeat(5000)} 前缀我的求职进度怎么样了后缀`, branches: [false, true] },
]) {
  test(`lexical search retains ${example.name}`, async () => {
    const { ids } = await evidence([example.text]);
    const flags = await pool.query(`SELECT search_document @@ websearch_to_tsquery('simple',$1) AS fulltext,
      strpos(lower(text),lower($1))>0 AS substring FROM "${schema}".context WHERE id=$2`, [example.query, ids[0]]);
    assert.deepEqual(Object.values(flags.rows[0]), example.branches, 'Fixture must exercise only the intended match branch');
    const hits = await store.searchLexical(reader, example.query, 8);
    assert.deepEqual(hits.map(hit => hit.item.id), ids);
    assert.equal(hits[0]!.item.text, example.text);
    assert.deepEqual(hits[0]!.methods, ['lexical']);
    assert.ok(Number.isFinite(hits[0]!.score));
  });
}

test('lexical search is exact full-text: a near-miss spelling is not a match', async () => {
  const { ids } = await evidence(['nearmissprobe hello worlt', 'nearmissprobe hello world']);
  const hits = await store.searchLexical(reader, 'nearmissprobe hello world', 8);
  assert.deepEqual(hits.map(hit => hit.item.id), [ids[1]]);
});

test('lexical search is owner-wide, hides disabled threads and other owners before its limit', async () => {
  const text = `scopeprobe ${'unrelated material '.repeat(20)}`;
  const first = await evidence(Array<string>(51).fill(text));
  const second = await evidence(Array<string>(60).fill('scopeprobe'));
  const disabled = await evidence(Array<string>(60).fill('scopeprobe'));
  const disabledThread = await store.getResource(admin, disabled.threadId);
  await store.updateResource(admin, disabled.threadId, { enabled: false }, disabledThread.revision);
  const foreignEvidence = await evidence(Array<string>(60).fill('scopeprobe'), foreign);
  const newestEnabled = second.ids.toReversed();
  for (const principal of [admin, reader]) {
    const hits = await store.searchLexical(principal, 'scopeprobe', 2);
    assert.deepEqual(hits.map(hit => hit.item.id), newestEnabled.slice(0, 2), 'Newer matches in a disabled thread or another owner must not consume candidate slots');
    assert.ok(hits.every(hit => hit.item.ownerId === admin.ownerId));
  }
  assert.deepEqual((await store.searchLexical(reader, 'scopeprobe', 50)).map(hit => hit.item.id), newestEnabled.slice(0, 50));
  const reachesEveryThread = await store.searchLexical(reader, 'unrelated material', 50);
  assert.equal(reachesEveryThread.length, 50);
  assert.ok(reachesEveryThread.every(hit => hit.item.threadId === first.threadId), 'One grant reaches the evidence of every enabled thread of its owner');
  const mine = await store.searchLexical(foreign, 'scopeprobe', 50);
  assert.deepEqual(mine.map(hit => hit.item.id), foreignEvidence.ids.toReversed().slice(0, 50));
  assert.ok(mine.every(hit => hit.item.ownerId === foreign.ownerId));
  assert.ok(Math.abs(mine[0]!.score - 0.1) < 0.000001, 'Score is ts_rank_cd');
  await store.updateResource(admin, disabled.threadId, { enabled: true }, disabledThread.revision + 1);
  assert.equal((await store.searchLexical(reader, 'scopeprobe', 1))[0]?.item.id, disabled.ids.at(-1), 'Enabling the thread restores its evidence');
});

test('CJK substring matching treats percent, underscore and backslash literally', async () => {
  const { ids } = await evidence([
    '前缀界% record', '前缀界_ record', '前缀界\\ record',
    '前缀界\\%_ record', '前缀界面 ordinary decoy record',
  ]);
  for (const [query, ordinals] of [
    ['界%', [0]], ['界_', [1]], ['界\\', [2, 3]], ['界\\%_', [3]],
  ] as const) {
    const hits = await store.searchLexical(reader, query, 50);
    assert.deepEqual(hits.map(hit => hit.item.id).sort(), ordinals.map(ordinal => ids[ordinal]).sort(), `Literal query ${JSON.stringify(query)}`);
  }
});

test('lexical substring matching retains one- and two-character queries', async () => {
  const { ids } = await evidence(['前缀琥珀后缀', '前缀琥盒后缀', '没有匹配']);
  for (const [query, ordinals] of [['琥', [0, 1]], ['琥珀', [0]]] as const) {
    const hits = await store.searchLexical(reader, query, 8);
    assert.deepEqual(hits.map(hit => hit.item.id).sort(), ordinals.map(ordinal => ids[ordinal]).sort());
  }
});

test('lexical ranking fetches payloads only after all matching candidates are ranked', async t => {
  const { ids } = await evidence([
    ...Array<string>(60).fill(`${'unrelated background '.repeat(1000)} hello world`),
    'hello world', 'hello big old far away world', 'hello world', 'hello worlt', 'hello world', 'hello big old far away world',
  ]);
  const searches = await observeSearch(t);
  const hits = await store.searchLexical(reader, 'hello world', 8);
  const adjacent = [...Array.from({ length: 60 }, (_, i) => i), 60, 62, 64].map(index => ids[index]!);
  assert.deepEqual(hits.map(hit => hit.item.id), [64, 62, 60, 59, 58, 57, 56, 55].map(index => ids[index]), 'Rank all candidates by score and then sequence, without an earlier candidate window');
  assert.ok(hits.every(hit => adjacent.includes(hit.item.id)), 'Loosely separated terms rank below adjacent ones');
  assert.ok(hits.every(hit => hit.score === hits[0]!.score));
  const ranking = searches.find(search => search.sql.includes('AS score'));
  assert.ok(ranking, 'Ranking statement must execute');
  const planNodes = nodes(ranking.plan);
  const ranked = planNodes.find(node => node['Subplan Name']?.startsWith('CTE '));
  assert.ok(ranked, 'Ranked IDs must be materialized before payload fetch');
  assert.ok(!nodes(ranked).some(node => node.Output?.some(value => /\bc\.data\b/.test(value))), 'No context payload may enter the ranking plan');
  assert.ok(planNodes.some(node => node['Index Name'] === 'context_pkey'), 'Fetch only final payload IDs through their primary key');
});

for (const query of ['？', '%', '_', '\\', '\\%_']) {
  test(`symbol-only lexical query ${JSON.stringify(query)} has no search key and matches nothing`, async t => {
    await evidence([`first ${query} evidence`, 'ordinary decoy', `last ${query} evidence`]);
    const searches = await observeSearch(t);
    assert.deepEqual(await store.searchLexical(reader, query, 8), []);
    assert.equal(searches.length, 0, 'A query without keys never reaches the ranking statement');
  });
}

test('lexical result limits stay bounded', async () => {
  for (const limit of [0, 51, 1.5, Number.NaN]) {
    await assert.rejects(store.searchLexical(admin, 'query', limit), error('INVALID_LIMIT'));
  }
});


test('lexical planner preference is local to its transaction on commit and rollback', async t => {
  const { threadId } = await evidence(['transactionprobe']);
  const searches = await observeSearch(t);
  const baseline = await pool.query('SHOW enable_seqscan');
  assert.equal(baseline.rows[0].enable_seqscan, 'on');
  await store.searchLexical(reader, 'transactionprobe', 8);
  const afterCommit = searches.length;
  assert.ok(afterCommit >= 1 && searches.every(search => search.seqscan === 'off'), 'Lexical query must avoid the TOAST-blind sequential-scan cost estimate');
  assert.equal((await pool.query('SHOW enable_seqscan')).rows[0].enable_seqscan, 'on', 'Do not leak planner preference through the pool after commit');

  await pool.query(`UPDATE "${schema}".resources SET data=jsonb_set(data,'{enabled}','"invalid boolean"') WHERE id=$1`, [threadId]);
  await assert.rejects(store.searchLexical(reader, 'transactionprobe', 8), (e: unknown) => (e as { code?: string }).code === '22P02');
  assert.ok(searches.length > afterCommit && searches.slice(afterCommit).every(search => search.seqscan === 'off'));
  assert.equal((await pool.query('SHOW enable_seqscan')).rows[0].enable_seqscan, 'on', 'Do not leak planner preference through the pool after rollback');
  await pool.query(`UPDATE "${schema}".resources SET data=jsonb_set(data,'{enabled}','true') WHERE id=$1`, [threadId]);
  await pool.query('SET enable_seqscan = off');
  try {
    await store.searchLexical(reader, 'no-match', 8);
    assert.equal((await pool.query('SHOW enable_seqscan')).rows[0].enable_seqscan, 'off', 'Restore the prior setting, not a hard-coded default');
  } finally { await pool.query('SET enable_seqscan = on'); }
});

let longText: Promise<void> | undefined;
const longTextFixture = () => (longText ??= buildLongText());
async function buildLongText() {
  const { threadId, binding } = await evidence([]);
  // Keep long values outside the heap to reproduce the planner's TOAST I/O blind spot.
  // This changes storage only in this disposable fixture, not the application schema.
  await pool.query(`ALTER TABLE "${schema}".context ALTER COLUMN text SET STORAGE EXTERNAL, ALTER COLUMN data SET STORAGE EXTERNAL, ALTER COLUMN search_document SET STORAGE EXTERNAL`);
  await pool.query(`INSERT INTO "${schema}".context(id,owner_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint)
    SELECT 'long-'||n,$1,$2,$3,'long-fixture',n,body,
      jsonb_build_object('id','long-'||n,'ownerId',$1::text,'threadId',$2::text,
        'nativeSessionId',$4::text,'archiveId','long-fixture','role','user','text',body,
        'occurredAt','2026-10-17T00:00:00.000Z','cut',false,'metadata','{}'::jsonb),md5(body)
    FROM generate_series(1,25000) n
    CROSS JOIN LATERAL (SELECT repeat('unrelated archive background memory history notes ',256)||n::text||
      CASE WHEN n=1 THEN ' longneedle' WHEN n=25000 THEN ' 前缀长文本检索专用短语后缀' ELSE '' END AS body) fixture`,
  [admin.ownerId, threadId, binding.id, binding.nativeSessionId]);
  await pool.query(`VACUUM (ANALYZE) "${schema}".context`);
  await pool.query(`ANALYZE "${schema}".resources`);
}
const plansOf = (search: { plan: Plan }) => nodes(search.plan);
const scansOf = (planNodes: Plan[]) => planNodes.filter(node => node['Relation Name'] === 'context' || node['Index Name']).map(node => ({ type: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'] }));

test('long-text word query uses the full-text index instead of a context sequential scan', async t => {
  await longTextFixture();
  // Deterministically exercise the planner cost crossover rather than rely on machine-specific timing or statistics.
  const searches = await observeSearch(t, 100);
  // The oldest row is the worst case for a newest-first scan.
  const hits = await store.searchLexical(reader, 'longneedle', 8);
  assert.deepEqual(hits.map(hit => hit.item.id), ['long-1']);
  const allNodes = searches.flatMap(plansOf);
  const ranking = searches.find(search => search.sql.includes('AS score'))!;
  const planNodes = plansOf(ranking);
  t.diagnostic(JSON.stringify({ seqscan: ranking.seqscan, milliseconds: ranking.milliseconds, scans: scansOf(allNodes) }));
  assert.ok(!allNodes.some(node => node['Relation Name'] === 'context' && node['Node Type'] === 'Seq Scan'), 'Do not scan and decompress every archived context text');
  assert.ok(planNodes.some(node => node['Index Name'] === 'context_search_document_idx'));
});

test('long-text CJK substring query does not sequentially scan and decompress every context text', async t => {
  await longTextFixture();
  const searches = await observeSearch(t, 100);
  const hits = await store.searchLexical(reader, '长文本检索专用短语', 8);
  assert.deepEqual(hits.map(hit => hit.item.id), ['long-25000']);
  const planNodes = plansOf(searches[0]!);
  t.diagnostic(JSON.stringify({ seqscan: searches[0]!.seqscan, milliseconds: searches[0]!.milliseconds, scans: scansOf(planNodes) }));
  assert.ok(!planNodes.some(node => node['Relation Name'] === 'context' && node['Node Type'] === 'Seq Scan'), 'Do not scan and decompress every archived context text');
});

test('high-frequency token query matches newest candidates without scanning every matching heap row', async t => {
  await longTextFixture();
  const searches = await observeSearch(t, 100);
  // "unrelated" appears in all 25,000 rows, mimicking high-frequency tokens like "0." or "the".
  const hits = await store.searchLexical(reader, 'unrelated', 8);
  assert.equal(hits.length, 8);
  assert.ok(hits.every(hit => Number(hit.item.id.replace('long-', '')) > 23000), 'High-frequency token must come from the newest window');
  const allNodes = searches.flatMap(plansOf);
  t.diagnostic(JSON.stringify({ queries: searches.map(s => ({ ms: s.milliseconds, scans: scansOf(plansOf(s)) })) }));
  assert.ok(!allNodes.some(node => node['Relation Name'] === 'context' && node['Node Type'] === 'Seq Scan'), 'Never seq-scan context');
  assert.ok(!allNodes.some(node => node['Index Name'] === 'context_search_document_idx'), 'High-frequency query must resolve from recent window without full GIN bitmap heap scan');
});

test('short non-trigram CJK query stays bounded to the recent window without scanning all archived rows', async t => {
  await longTextFixture();
  const searches = await observeSearch(t, 100);
  // 1-2 char CJK patterns ("嗯", "菠萝") produce no pg_trgm GIN key; without a window bound Postgres scans every row.
  const miss = await store.searchLexical(reader, '菠萝', 8);
  assert.deepEqual(miss, []);
  const hit = await store.searchLexical(reader, '短语', 8);
  assert.deepEqual(hit.map(item => item.item.id), ['long-25000']);
  const allNodes = searches.flatMap(plansOf);
  assert.ok(!allNodes.some(node => node['Relation Name'] === 'context' && node['Node Type'] === 'Seq Scan'), 'Never seq-scan context');
  assert.ok(searches.every(search => search.sql.includes('recent_window')), 'Non-trigram CJK queries must use the bounded recent window');
});
