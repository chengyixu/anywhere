import type { PoolClient } from 'pg';
import type { ContextItem, ContextPage, Principal, SearchHit, SessionBinding } from '../../contracts/index.js';
import type { EmbeddingChunk, ProjectionInput } from '../../domain/ports.js';
import { createHash } from 'node:crypto';
import { EMBEDDING_INDEX_VERSION, EMBEDDING_MAX_CHUNKS } from '../embeddings/index-version.js';
import { bounded, fail, fingerprint, id, requireProject, requireVector } from './base.js';
import { RegistryStore } from './registry.js';
import { fullTextQuery } from './lexical-query.js';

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
        const archivePart = part.kind !== undefined || part.name !== undefined || part.cut !== undefined
          ? { ...(part.kind !== undefined ? {kind:part.kind} : {}), ...(part.name !== undefined ? {name:part.name} : {}), ...(part.cut !== undefined ? {cut:part.cut} : {}) } : undefined;
        const data = {id:id(),ownerId:stored.ownerId,projectId:stored.projectId,threadId:stored.threadId,sourceId:stored.sourceId,nativeSessionId:stored.nativeSessionId,archiveId:exchange.archiveId,role:part.role,text:part.text,occurredAt:exchange.occurredAt,cut:exchange.cut || (part.cut ?? 0)>0,metadata:{...exchange.metadata,archivePartOrdinal:part.ordinal,...(archivePart ? {archivePart} : {})}};
        const observed = exchange.metadata.timestampKind === 'observed' || exchange.metadata.occurrenceTime === 'unknown';
        const stableMetadata = Object.fromEntries(Object.entries(data.metadata).filter(([key]) => !['observedAt', 'captured'].includes(key)));
        const hash = fingerprint({role:part.role,text:part.text,...(observed ? {} : {occurredAt:exchange.occurredAt}),metadata:stableMetadata});
        const result = await c.query('INSERT INTO context(id,owner_id,project_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(binding_id,archive_id,ordinal) DO NOTHING RETURNING id', [data.id,data.ownerId,data.projectId,data.threadId,stored.id,data.archiveId,part.ordinal,part.text,data,hash]);
        if (result.rowCount) { await c.query('INSERT INTO embedding_jobs(context_id) VALUES($1)', [data.id]); imported++; }
        else {
          const previous = (await c.query<{id:string;fingerprint:string;data:ContextItem}>('SELECT id,fingerprint,data FROM context WHERE binding_id=$1 AND archive_id=$2 AND ordinal=$3 FOR UPDATE', [stored.id,exchange.archiveId,part.ordinal])).rows[0];
          if (previous?.fingerprint !== hash) {
            const legacyMetadata = Object.fromEntries(Object.entries(stableMetadata).filter(([key])=>key!=='archivePart'));
            const legacyHash = fingerprint({role:part.role,text:part.text,...(observed ? {} : {occurredAt:exchange.occurredAt}),metadata:legacyMetadata});
            if (!previous || !archivePart || previous.data.metadata.archivePart !== undefined || previous.fingerprint !== legacyHash) {
              return fail('ARCHIVE_CONFLICT', 'Archived part identity was reused with different evidence', 409);
            }
            // A matching pre-provenance record can be enriched once; role, text and stable time still must match.
            await c.query('UPDATE context SET data=$2,fingerprint=$3 WHERE id=$1',[previous.id,{...previous.data,cut:data.cut,metadata:{...previous.data.metadata,archivePart}},hash]);
          }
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
  async recentContext(principal:Principal,projectIds:string[],limit:number):Promise<ContextItem[]>{
    bounded(limit,50);return this.tx(async c=>{
      for(const projectId of projectIds)await this.projectReadable(c,principal,projectId);
      const result=await c.query<ContextRow>('SELECT c.data,c.sequence FROM context c JOIN resources p ON p.id=c.project_id WHERE c.owner_id=$1 AND c.project_id=ANY($2::text[]) AND (p.data->>\'enabled\')::boolean ORDER BY c.sequence DESC LIMIT $3',[principal.ownerId,projectIds,limit]);
      return result.rows.map(item);
    });
  }
  async recentOwnerContext(principal:Principal,limit:number):Promise<ContextItem[]>{
    bounded(limit,50);return this.tx(async c=>{
      if(principal.grantId){
        const live=(await c.query<{principal:Principal}>('SELECT principal FROM tokens WHERE id=$1 AND revoked=false',[principal.grantId])).rows[0]?.principal;
        if(!live||live.ownerId!==principal.ownerId||live.subjectId!==principal.subjectId)return fail('FORBIDDEN','The submitting grant was revoked',403);
        const subject=await c.query('SELECT id FROM resources WHERE id=$1 AND owner_id=$2',[live.subjectId,live.ownerId]);
        if(subject.rowCount)await this.activeAncestry(c,live,live.subjectId);
        principal=live;
      }
      const projects=principal.admin?undefined:(await c.query<{id:string}>('SELECT id FROM resources WHERE owner_id=$1 AND kind=\'project\' AND id=ANY($2::text[]) AND (data->>\'enabled\')::boolean ORDER BY id',[principal.ownerId,principal.projectIds])).rows.map(row=>row.id);
      const result=await c.query<ContextRow>('SELECT c.data,c.sequence FROM context c JOIN resources p ON p.id=c.project_id WHERE c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND (p.data->>\'enabled\')::boolean ORDER BY c.sequence DESC LIMIT $4',[principal.ownerId,principal.admin,projects??[],limit]);
      return result.rows.map(item);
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
      if (principal.admin && projectId === undefined) {
        principal = { ...principal, admin: false, projectIds: (await c.query<{id:string}>('SELECT id FROM resources WHERE owner_id=$1 AND kind=\'project\' AND (data->>\'enabled\')::boolean ORDER BY id',[principal.ownerId])).rows.map(row=>row.id) };
      }
      // TOAST-heavy archives make sequential scans look cheap; favor existing search indexes for this transaction only.
      await c.query('SET LOCAL enable_seqscan = off');
      const shape = await c.query<{constant_score:boolean}>(`SELECT numnode(websearch_to_tsquery('simple',$1))=0 AND cardinality(show_trgm($1))=0 AS constant_score`, [query]);
      const constantScore = shape.rows[0]!.constant_score;
      const fullTextInput=fullTextQuery(query);
      const substring = `c.text ILIKE '%' || replace(replace(replace($1,'\\','\\\\'),'%','\\%'),'_','\\_') || '%'`;
      // With neither lexemes nor trigrams every score is zero. A CASE retains threshold-zero matches without a full GIN scan.
      const fullTextParameter=constantScore||fullTextInput===query?'$1':'$7';
      const matches = constantScore
        ? `CASE WHEN current_setting('pg_trgm.similarity_threshold')::real<=0 THEN true ELSE ${substring} END`
        : `(c.search_document @@ websearch_to_tsquery('simple',${fullTextParameter}) OR c.text % $1 OR ${substring})`;
      const score = constantScore ? '0::real' : `(ts_rank_cd(c.search_document,websearch_to_tsquery('simple',${fullTextParameter}))+similarity(c.text,$1))`;
      const result = await c.query<ContextRow>(`WITH ranked AS MATERIALIZED (
        SELECT c.id,c.sequence,${score} AS score
        FROM context c JOIN resources p ON p.id=c.project_id
        WHERE c.owner_id=$2 AND ($3 OR c.project_id=ANY($4::text[])) AND ($5::text IS NULL OR c.project_id=$5)
          AND (p.data->>'enabled')::boolean AND ${matches}
        ORDER BY score DESC,c.sequence DESC LIMIT $6
      ) SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id
        ORDER BY r.score DESC,r.sequence DESC`, fullTextInput===query||constantScore?[query,principal.ownerId,principal.admin,principal.projectIds,projectId??null,limit]:[query,principal.ownerId,principal.admin,principal.projectIds,projectId??null,limit,fullTextInput]);
      return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['lexical']}));
    });
  }
  async searchVector(principal: Principal, vector: number[], model: string, projectId: string | undefined, limit: number): Promise<SearchHit[]> {
    requireVector(vector); bounded(limit,50);
    return this.tx(async c => {
      if (projectId) await this.projectReadable(c,principal,projectId);
      if (principal.admin && projectId === undefined) {
        principal = { ...principal, admin: false, projectIds: (await c.query<{id:string}>('SELECT id FROM resources WHERE owner_id=$1 AND kind=\'project\' AND (data->>\'enabled\')::boolean ORDER BY id',[principal.ownerId])).rows.map(row=>row.id) };
      }
      // Keep exact scoring behind scope and metadata guards; materialize scalars, then fetch only the ranked parent payloads.
      const result = await c.query<ContextRow>(`WITH scored AS MATERIALIZED (
        SELECT c.id,c.sequence,CASE WHEN c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND ($4::text IS NULL OR c.project_id=$4)
          AND (p.data->>'enabled')::boolean AND e.model=$5 AND e.dimensions=$6 AND i.index_version=$9 AND i.source_fingerprint=c.fingerprint
          THEN 1-(e.value <=> $7::vector) END AS score
        FROM embedding_chunks e JOIN embedding_indexes i ON i.context_id=e.context_id AND i.model=e.model
        JOIN context c ON c.id=e.context_id JOIN resources p ON p.id=c.project_id
        WHERE c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND ($4::text IS NULL OR c.project_id=$4)
          AND e.model=$5 AND e.dimensions=$6 AND (p.data->>'enabled')::boolean
        UNION ALL
        SELECT c.id,c.sequence,CASE WHEN c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND ($4::text IS NULL OR c.project_id=$4)
          AND (p.data->>'enabled')::boolean AND e.model=$5 AND e.dimensions=$6
          THEN 1-(e.value <=> $7::vector) END AS score
        FROM embeddings e JOIN context c ON c.id=e.context_id JOIN resources p ON p.id=c.project_id
        WHERE c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND ($4::text IS NULL OR c.project_id=$4)
          AND e.model=$5 AND e.dimensions=$6 AND (p.data->>'enabled')::boolean
          AND NOT EXISTS(SELECT 1 FROM embedding_indexes i WHERE i.context_id=c.id AND i.model=$5)
      ), parents AS (SELECT id,sequence,max(score) AS score FROM scored WHERE score IS NOT NULL GROUP BY id,sequence),
      ranked AS MATERIALIZED (SELECT id,sequence,score FROM parents ORDER BY score DESC,sequence DESC LIMIT $8)
      SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`, [principal.ownerId,principal.admin,principal.projectIds,projectId??null,model,vector.length,JSON.stringify(vector),limit,EMBEDDING_INDEX_VERSION]);
      return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['semantic']}));
    });
  }
  private async enqueueMissing(c: PoolClient, limit: number, model: string): Promise<void> {
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    await c.query(`INSERT INTO embedding_jobs(context_id,model)
      SELECT c.id,$1 FROM context c
      WHERE NOT EXISTS(SELECT 1 FROM embedding_indexes i WHERE i.context_id=c.id AND i.model=$1 AND i.index_version=$2 AND i.source_fingerprint=c.fingerprint)
        AND NOT EXISTS(SELECT 1 FROM embedding_jobs j WHERE j.context_id=c.id AND (j.model IS NULL OR j.model=$1))
      ORDER BY c.sequence LIMIT $3
      ON CONFLICT(context_id) DO UPDATE SET model=EXCLUDED.model,attempts=0,error_code=NULL,next_attempt_at=now()
      WHERE embedding_jobs.model IS DISTINCT FROM EXCLUDED.model`, [model,EMBEDDING_INDEX_VERSION,limit]);
    await c.query(`UPDATE embedding_jobs SET model=$1 WHERE context_id IN(
      SELECT j.context_id FROM embedding_jobs j JOIN context c ON c.id=j.context_id
      WHERE j.model IS NULL AND j.next_attempt_at<=now() ORDER BY c.sequence LIMIT $2)`, [model,limit]);
  }
  async pendingEmbeddings(limit: number, model?: string): Promise<ContextItem[]> {
    bounded(limit,100);
    return this.tx(async c => {
      if (model !== undefined) await this.enqueueMissing(c,limit,model);
      return (await c.query<ContextRow>(`SELECT c.data,c.sequence FROM embedding_jobs j JOIN context c ON c.id=j.context_id
        WHERE j.next_attempt_at<=now() AND ($2::text IS NULL OR j.model=$2)
        ORDER BY c.sequence LIMIT $1`, [limit,model??null])).rows.map(item);
    });
  }
  async saveEmbedding(contextId: string, model: string, vector: number[]): Promise<void> {
    requireVector(vector);
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    await this.tx(async c => {
      const exists = await c.query('SELECT 1 FROM context WHERE id=$1 FOR UPDATE',[contextId]);
      if (!exists.rowCount) fail('NOT_FOUND', 'Context item not found',404);
      await c.query('DELETE FROM embedding_indexes WHERE context_id=$1 AND model=$2',[contextId,model]);
      await c.query('INSERT INTO embeddings(context_id,model,dimensions,value) VALUES($1,$2,$3,$4::vector) ON CONFLICT(context_id,model) DO UPDATE SET dimensions=EXCLUDED.dimensions,value=EXCLUDED.value',[contextId,model,vector.length,JSON.stringify(vector)]);
      await c.query('DELETE FROM embedding_jobs WHERE context_id=$1',[contextId]);
    });
  }
  async saveEmbeddingChunks(contextId: string, model: string, chunks: EmbeddingChunk[]): Promise<void> {
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    if (!chunks.length || chunks.length > EMBEDDING_MAX_CHUNKS) fail('INVALID_EMBEDDING_CHUNKS', 'A bounded complete chunk index is required');
    await this.tx(async c => {
      const row = (await c.query<{text:string;fingerprint:string}>('SELECT text,fingerprint FROM context WHERE id=$1 FOR UPDATE',[contextId])).rows[0];
      if (!row) return fail('NOT_FOUND', 'Context item not found',404);
      const characters = Array.from(row.text).length;
      const dimensions = chunks[0]!.vector.length;
      for (const [ordinal, chunk] of chunks.entries()) {
        requireVector(chunk.vector);
        const previous = chunks[ordinal-1];
        if (chunk.ordinal !== ordinal || !Number.isSafeInteger(chunk.start) || !Number.isSafeInteger(chunk.end)
          || chunk.start < 0 || chunk.end <= chunk.start || chunk.end > characters || chunk.vector.length !== dimensions
          || (!previous && chunk.start !== 0) || (previous && (chunk.start < previous.start || chunk.start > previous.end || chunk.end <= previous.end))) {
          fail('INVALID_EMBEDDING_CHUNKS', 'Chunks must have ordered Unicode offsets, consistent dimensions and full source coverage');
        }
      }
      if (chunks.at(-1)!.end !== characters) fail('INVALID_EMBEDDING_CHUNKS', 'Chunks must cover the end of the source');
      await c.query('DELETE FROM embedding_indexes WHERE context_id=$1 AND model=$2',[contextId,model]);
      await c.query(`INSERT INTO embedding_indexes(context_id,model,index_version,dimensions,source_digest,source_fingerprint,source_characters,chunk_count)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[contextId,model,EMBEDDING_INDEX_VERSION,dimensions,createHash('sha256').update(row.text).digest('hex'),row.fingerprint,characters,chunks.length]);
      for (const chunk of chunks) await c.query(`INSERT INTO embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,value)
        VALUES($1,$2,$3,$4,$5,$6,$7::vector)`,[contextId,model,chunk.ordinal,chunk.start,chunk.end,dimensions,JSON.stringify(chunk.vector)]);
      await c.query('DELETE FROM embeddings WHERE context_id=$1 AND model=$2',[contextId,model]);
      await c.query('DELETE FROM embedding_jobs WHERE context_id=$1 AND (model IS NULL OR model=$2)',[contextId,model]);
    });
  }
  async failEmbedding(contextId: string, code: string): Promise<void> {
    // Store only a bounded machine code; provider response bodies can contain sensitive evidence.
    const errorCode = /^[a-zA-Z0-9_.-]{1,128}$/.test(code) ? code : 'embedding_failed';
    await this.tx(async c => {
      await c.query(`UPDATE embedding_jobs SET attempts=attempts+1,error_code=$2,
        next_attempt_at=now()+make_interval(secs => LEAST(3600,30*power(2,LEAST(attempts,7)))::integer)
        WHERE context_id=$1`,[contextId,errorCode]);
    });
  }
  async embeddingStatus(principal: Principal, projectId: string, model: string): Promise<{model:string;total:number;indexed:number;pending:number;failed:number}> {
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    return this.tx(async c => {
      await this.projectReadable(c,principal,projectId);
      const rows = await c.query<{total:string;indexed:string;failed:string}>(`SELECT count(*) AS total,
        count(*) FILTER(WHERE i.context_id IS NOT NULL) AS indexed,
        count(*) FILTER(WHERE i.context_id IS NULL AND j.error_code IS NOT NULL AND (j.model IS NULL OR j.model=$3)) AS failed
        FROM context c LEFT JOIN embedding_indexes i ON i.context_id=c.id AND i.model=$3 AND i.index_version=$4 AND i.source_fingerprint=c.fingerprint
        LEFT JOIN embedding_jobs j ON j.context_id=c.id WHERE c.owner_id=$1 AND c.project_id=$2`,[principal.ownerId,projectId,model,EMBEDDING_INDEX_VERSION]);
      const total = Number(rows.rows[0]!.total), indexed = Number(rows.rows[0]!.indexed), failed = Number(rows.rows[0]!.failed);
      return {model,total,indexed,pending:total-indexed-failed,failed};
    });
  }
  async requeueEmbeddings(principal: Principal, projectId: string, model: string): Promise<number> {
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    return this.tx(async c => {
      await this.projectReadable(c,principal,projectId);
      await c.query(`DELETE FROM embedding_indexes WHERE model=$3 AND context_id IN(SELECT id FROM context WHERE owner_id=$1 AND project_id=$2)`,[principal.ownerId,projectId,model]);
      await c.query(`DELETE FROM embeddings WHERE model=$3 AND context_id IN(SELECT id FROM context WHERE owner_id=$1 AND project_id=$2)`,[principal.ownerId,projectId,model]);
      const result = await c.query(`INSERT INTO embedding_jobs(context_id,model)
        SELECT id,$3 FROM context WHERE owner_id=$1 AND project_id=$2
        ON CONFLICT(context_id) DO UPDATE SET model=EXCLUDED.model,attempts=0,error_code=NULL,next_attempt_at=now()`,[principal.ownerId,projectId,model]);
      return result.rowCount ?? 0;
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
