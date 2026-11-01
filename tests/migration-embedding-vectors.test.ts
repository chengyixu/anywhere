import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../src/infrastructure/postgres/migrations.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required; integration tests never silently skip');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(databaseUrl).hostname), 'Migration tests require an isolated local PostgreSQL');
const pool = new Pool({ connectionString: databaseUrl });
const schema = `vectors_test_${randomUUID().replaceAll('-', '')}`;
const q = `"${schema}"`;

// The database exactly as migrations 001-004 leave it, with a chunk table that stores a vector on every row.
before(async () => {
  await pool.query(`BEGIN; SELECT pg_advisory_xact_lock(hashtext('anywhere:database-extensions')); CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public; CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public; COMMIT`);
  await pool.query(`CREATE SCHEMA ${q}; CREATE TABLE ${q}.migrations(version integer PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const [index, file] of ['001-initial.sql', '002-embedding-chunks.sql', '003-social-media.sql', '004-remove-projects.sql'].entries()) {
    const sql = (await readFile(new URL(`../src/infrastructure/postgres/${file}`, import.meta.url), 'utf8')).replaceAll('__SCHEMA__', q);
    await pool.query(sql);
    await pool.query(`INSERT INTO ${q}.migrations(version,digest) VALUES($1,$2)`, [index + 1, createHash('sha256').update(sql).digest('hex')]);
  }
  await pool.query(`INSERT INTO ${q}.resources(id,owner_id,kind,parent_id,data) VALUES('s','o','source',NULL,'{}'),('t','o','thread',NULL,'{}')`);
  await pool.query(`INSERT INTO ${q}.bindings(id,owner_id,source_id,thread_id,agent,native_session_id,gateway_session_id,data) VALUES('b','o','s','t','pi','n','g','{}')`);
  await pool.query(`INSERT INTO ${q}.context(id,owner_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint)
    SELECT 'c'||n,'o','t','b','a',n,'text','{}','f' FROM generate_series(1,6) n`);
  await pool.query(`INSERT INTO ${q}.embedding_indexes(context_id,model,index_version,dimensions,source_digest,source_fingerprint,source_characters,chunk_count)
    SELECT 'c'||n,'m','v',2,'d','f',4,2 FROM generate_series(1,6) n`);
  await pool.query(`INSERT INTO ${q}.embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,value)
    SELECT 'c'||n,'m',o,0,4,2,CASE WHEN n<=4 THEN '[1,0]' ELSE '[0,1]' END::vector FROM generate_series(1,6) n CROSS JOIN generate_series(0,1) o`);
  await migrate(pool, { schema });
});
after(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${q} CASCADE`); await pool.end(); });

test('migration keeps every chunk and stores each distinct vector once', async () => {
  const vectors = (await pool.query<{ value: string; dimensions: number }>(`SELECT value::text,dimensions FROM ${q}.embedding_vectors ORDER BY value::text`)).rows;
  assert.deepEqual(vectors, [{ value: '[0,1]', dimensions: 2 }, { value: '[1,0]', dimensions: 2 }]);
  const chunks = (await pool.query<{ value: string; n: string }>(`SELECT v.value::text,count(*)::text AS n FROM ${q}.embedding_chunks c JOIN ${q}.embedding_vectors v ON v.model=c.model AND v.digest=c.digest GROUP BY 1 ORDER BY 1`)).rows;
  assert.deepEqual(chunks, [{ value: '[0,1]', n: '4' }, { value: '[1,0]', n: '8' }]);
  assert.equal((await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='embedding_chunks' AND column_name='value'`, [schema])).rowCount, 0, 'Chunks no longer carry a vector of their own');
});

test('chunks still follow their index and cannot reference a missing vector', async () => {
  await assert.rejects(pool.query(`INSERT INTO ${q}.embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,digest) VALUES('c1','m',9,0,4,2,'missing')`), /foreign key/);
  await pool.query(`DELETE FROM ${q}.embedding_indexes WHERE context_id='c1'`);
  assert.equal((await pool.query(`SELECT 1 FROM ${q}.embedding_chunks WHERE context_id='c1'`)).rowCount, 0);
});
