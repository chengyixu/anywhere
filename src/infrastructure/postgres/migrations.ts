import type { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export interface PostgresOptions { schema?: string; }

export function schemaName(schema = 'anywhere'): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid PostgreSQL schema name');
  return `"${schema}"`;
}

/** Explicit migration admission; callers supply the database and no data is deleted. */
export async function migrate(pool: Pool, options: { schema?: string } = {}): Promise<void> {
  const schema = schemaName(options.schema);
  const migrations = await Promise.all(['001-initial.sql', '002-embedding-chunks.sql', '003-social-media.sql', '004-remove-projects.sql', '005-embedding-vectors.sql', '006-retrieval-indexes.sql'].map(async (file, index) => {
    const sql = (await readFile(new URL(`./${file}`, import.meta.url), 'utf8')).replaceAll('__SCHEMA__', schema);
    return { version: index + 1, sql, digest: createHash('sha256').update(sql).digest('hex') };
  }));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('anywhere:database-extensions'))");
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public; CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`anywhere:migrate:${schema}`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.migrations(version integer PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const { version, sql, digest } of migrations) {
      const existing = await client.query(`SELECT digest FROM ${schema}.migrations WHERE version=$1`, [version]);
      if (existing.rowCount && existing.rows[0].digest !== digest) throw new Error(`Migration ${version} checksum differs from applied migration`);
      if (!existing.rowCount) {
        await client.query(sql);
        await client.query(`INSERT INTO ${schema}.migrations(version,digest) VALUES($1,$2)`, [version, digest]);
      }
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
