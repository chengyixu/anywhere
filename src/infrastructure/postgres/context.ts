import type { PoolClient } from 'pg';
import type { ContextItem, ContextPage, Principal, SearchHit, SessionBinding } from '../../contracts/index.js';
import type { ProjectionInput } from '../../domain/ports.js';
import { bounded, fail, fingerprint, id, requireProject, requireVector } from './base.js';
import { RegistryStore } from './registry.js';

type ContextRow = { data: Omit<ContextItem,'sequence'>; sequence: string; score?: number };
const item = (row: ContextRow): ContextItem => ({...row.data,sequence:Number(row.sequence)});

export class ContextStore extends RegistryStore {
  async projectExchange(input: ProjectionInput): Promise<number> {
    return this.tx(async c => {
      const { binding,exchange } = input;
      // Serialize publication through commit per project: sequence allocation cannot overtake an uncommitted earlier publication.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`context-publication:${binding.ownerId}:${binding.projectId}`]);
      const stored = (await c.query<{data:SessionBinding}>('SELECT data FROM bindings WHERE id=$1 FOR UPDATE', [binding.id])).rows[0]?.data;
      if (!stored) return fail('INVALID_ARCHIVE_BINDING', 'Archive binding is unavailable', 403);
      if (fingerprint(stored) !== fingerprint(binding) || exchange.agent !== stored.agent || exchange.sessionId !== stored.gatewaySessionId) return fail('INVALID_ARCHIVE_BINDING', 'Archive identity does not match its stored binding', 403);
      const p: Principal = {ownerId:stored.ownerId,subjectId:stored.sourceId,admin:false,projectIds:[stored.projectId]};
      await this.projectThread(c,p,stored.projectId,stored.threadId);
      const source = await this.resource(c,p,stored.sourceId);
      if (!source.enabled) fail('RESOURCE_DISABLED', 'Source is disabled', 403);
      let imported = 0;
      const ordinals = new Set<number>();
      for (const part of input.parts) {
        if (!Number.isSafeInteger(part.ordinal) || part.ordinal < 0 || ordinals.has(part.ordinal)) fail('INVALID_ARCHIVE_PART', 'Archive part ordinals must be unique nonnegative integers');
        ordinals.add(part.ordinal);
        const data = {id:id(),ownerId:stored.ownerId,projectId:stored.projectId,threadId:stored.threadId,sourceId:stored.sourceId,nativeSessionId:stored.nativeSessionId,archiveId:exchange.archiveId,role:part.role,text:part.text,occurredAt:exchange.occurredAt,cut:exchange.cut,metadata:{...exchange.metadata,archivePartOrdinal:part.ordinal}};
        const observed = exchange.metadata.timestampKind === 'observed' || exchange.metadata.occurrenceTime === 'unknown';
        const stableMetadata = Object.fromEntries(Object.entries(data.metadata).filter(([key]) => !['observedAt', 'captured'].includes(key)));
        const hash = fingerprint({role:part.role,text:part.text,...(observed ? {} : {occurredAt:exchange.occurredAt}),metadata:stableMetadata});
        const result = await c.query('INSERT INTO context(id,owner_id,project_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(binding_id,archive_id,ordinal) DO NOTHING RETURNING id', [data.id,data.ownerId,data.projectId,data.threadId,stored.id,data.archiveId,part.ordinal,part.text,data,hash]);
        if (result.rowCount) { await c.query('INSERT INTO embedding_jobs(context_id) VALUES($1)', [data.id]); imported++; }
        else {
          const previous = await c.query<{fingerprint:string}>('SELECT fingerprint FROM context WHERE binding_id=$1 AND archive_id=$2 AND ordinal=$3', [stored.id,exchange.archiveId,part.ordinal]);
          if (previous.rows[0]?.fingerprint !== hash) fail('ARCHIVE_CONFLICT', 'Archived part identity was reused with different evidence', 409);
        }
      }
      return imported;
    });
  }
  private async projectReadable(c: PoolClient, p: Principal, projectId: string): Promise<void> {
    requireProject(p,projectId);
    const resource = await this.resource(c,p,projectId);
    if (resource.kind !== 'project') fail('INVALID_PROJECT', 'A project is required');
    if (!resource.enabled) fail('RESOURCE_DISABLED', 'Project is disabled', 403);
  }
  async listContext(principal: Principal, projectId: string, after: number, limit: number): Promise<ContextPage> {
    bounded(limit,100); bounded(after,Number.MAX_SAFE_INTEGER,0);
    return this.tx(async c => {
      await this.projectReadable(c,principal,projectId);
      const result = await c.query<ContextRow>('SELECT data,sequence FROM context WHERE owner_id=$1 AND project_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4', [principal.ownerId,projectId,after,limit+1]);
      const items = result.rows.slice(0,limit).map(item);
      return {items,cursor:items.at(-1)?.sequence ?? after,hasMore:result.rows.length>limit};
    });
  }
  async fetchContext(principal: Principal, contextId: string, neighbors: number): Promise<ContextItem[]> {
    bounded(neighbors,20,0);
    return this.tx(async c => {
      const result = await c.query<ContextRow>('SELECT data,sequence FROM context WHERE id=$1 AND owner_id=$2', [contextId,principal.ownerId]);
      const row = result.rows[0];
      if (!row) fail('NOT_FOUND', 'Context item not found',404);
      const center = item(row!);
      await this.projectReadable(c,principal,center.projectId);
      const params = [principal.ownerId,center.projectId,center.threadId,center.sequence,neighbors];
      const before = await c.query<ContextRow>('SELECT data,sequence FROM context WHERE owner_id=$1 AND project_id=$2 AND thread_id=$3 AND sequence<$4 ORDER BY sequence DESC LIMIT $5',params);
      const after = await c.query<ContextRow>('SELECT data,sequence FROM context WHERE owner_id=$1 AND project_id=$2 AND thread_id=$3 AND sequence>$4 ORDER BY sequence LIMIT $5',params);
      return [...before.rows.reverse().map(item),center,...after.rows.map(item)];
    });
  }
  async searchLexical(principal: Principal, query: string, projectId: string | undefined, limit: number): Promise<SearchHit[]> {
    bounded(limit,50);
    return this.tx(async c => {
      if (projectId) await this.projectReadable(c,principal,projectId);
      const result = await c.query<ContextRow>(`SELECT c.data,c.sequence,
        (ts_rank_cd(c.search_document,websearch_to_tsquery('simple',$1))+similarity(c.text,$1)) AS score
        FROM context c JOIN resources p ON p.id=c.project_id
        WHERE c.owner_id=$2 AND ($3 OR c.project_id=ANY($4::text[])) AND ($5::text IS NULL OR c.project_id=$5)
          AND (p.data->>'enabled')::boolean
          AND (c.search_document @@ websearch_to_tsquery('simple',$1) OR c.text % $1 OR c.text ILIKE '%' || replace(replace(replace($1,'\\','\\\\'),'%','\\%'),'_','\\_') || '%')
        ORDER BY score DESC,c.sequence DESC LIMIT $6`, [query,principal.ownerId,principal.admin,principal.projectIds,projectId??null,limit]);
      return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['lexical']}));
    });
  }
  async searchVector(principal: Principal, vector: number[], model: string, projectId: string | undefined, limit: number): Promise<SearchHit[]> {
    requireVector(vector); bounded(limit,50);
    return this.tx(async c => {
      if (projectId) await this.projectReadable(c,principal,projectId);
      // MATERIALIZED applies ownership/model/dimension restrictions before any vector arithmetic.
      const result = await c.query<ContextRow>(`WITH allowed AS MATERIALIZED (
        SELECT c.data,c.sequence,e.value FROM embeddings e JOIN context c ON c.id=e.context_id JOIN resources p ON p.id=c.project_id
        WHERE c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND ($4::text IS NULL OR c.project_id=$4)
          AND e.model=$5 AND e.dimensions=$6 AND (p.data->>'enabled')::boolean
      ) SELECT data,sequence,1-(value <=> $7::vector) AS score FROM allowed ORDER BY value <=> $7::vector,sequence DESC LIMIT $8`, [principal.ownerId,principal.admin,principal.projectIds,projectId??null,model,vector.length,JSON.stringify(vector),limit]);
      return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['semantic']}));
    });
  }
  async pendingEmbeddings(limit: number): Promise<ContextItem[]> {
    bounded(limit,100);
    return this.tx(async c => (await c.query<ContextRow>('SELECT c.data,c.sequence FROM embedding_jobs j JOIN context c ON c.id=j.context_id ORDER BY c.sequence LIMIT $1',[limit])).rows.map(item));
  }
  async saveEmbedding(contextId: string, model: string, vector: number[]): Promise<void> {
    requireVector(vector);
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    await this.tx(async c => {
      const exists = await c.query('SELECT 1 FROM context WHERE id=$1 FOR UPDATE',[contextId]);
      if (!exists.rowCount) fail('NOT_FOUND', 'Context item not found',404);
      await c.query('INSERT INTO embeddings(context_id,model,dimensions,value) VALUES($1,$2,$3,$4::vector) ON CONFLICT(context_id,model) DO UPDATE SET dimensions=EXCLUDED.dimensions,value=EXCLUDED.value',[contextId,model,vector.length,JSON.stringify(vector)]);
      await c.query('DELETE FROM embedding_jobs WHERE context_id=$1',[contextId]);
    });
  }
  async getCursor(principal: Principal, consumer: string, projectId: string): Promise<number> {
    return this.tx(async c => {
      await this.projectReadable(c,principal,projectId);
      const result = await c.query<{sequence:string}>('SELECT sequence FROM cursors WHERE owner_id=$1 AND subject_id=$2 AND consumer=$3 AND project_id=$4',[principal.ownerId,principal.subjectId,consumer,projectId]);
      return Number(result.rows[0]?.sequence ?? 0);
    });
  }
  async ackCursor(principal: Principal, consumer: string, projectId: string, through: number): Promise<number> {
    bounded(through,Number.MAX_SAFE_INTEGER,0);
    if (!consumer.trim() || consumer.length>256) fail('INVALID_CONSUMER', 'A consumer identifier is required');
    return this.tx(async c => {
      await this.projectReadable(c,principal,projectId);
      if (through>0) {
        const exists = await c.query('SELECT 1 FROM context WHERE owner_id=$1 AND project_id=$2 AND sequence=$3',[principal.ownerId,projectId,through]);
        if (!exists.rowCount) fail('INVALID_CURSOR', 'Cursor must identify committed context in this project');
      }
      const result = await c.query<{sequence:string}>('INSERT INTO cursors(owner_id,subject_id,consumer,project_id,sequence) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner_id,subject_id,consumer,project_id) DO UPDATE SET sequence=GREATEST(cursors.sequence,EXCLUDED.sequence) RETURNING sequence',[principal.ownerId,principal.subjectId,consumer,projectId,through]);
      return Number(result.rows[0]!.sequence);
    });
  }
}
