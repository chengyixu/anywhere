import type { PoolClient } from 'pg';
import { ContextItemSchema, type ContextItem, type ContextPage, type Principal, type SearchHit, type SessionBinding } from '../../contracts/index.js';
import type { EmbeddingChunk, ProjectionInput } from '../../domain/ports.js';
import { createHash } from 'node:crypto';
import { EMBEDDING_INDEX_VERSION, EMBEDDING_MAX_CHUNKS } from '../embeddings/index-version.js';
import { bounded, fail, fingerprint, id, requireVector } from './base.js';
import { RegistryStore } from './registry.js';
import { hasCjk, hasTrigramKey, substringPattern } from './lexical-query.js';

const RECENT_LEXICAL_WINDOW = 2000;
const FALLBACK_OWNER_ITEM_LIMIT = 10000;
const lexicalCandidateLimit = (limit: number) => Math.min(200, Math.max(limit * 10, 64));
const vectorCandidateLimit = (limit: number) => Math.min(256, Math.max(limit * 6, 48));
const vectorHitLimit = (limit: number) => Math.min(1024, Math.max(limit * 32, 512));
type ContextRow = { data: Omit<ContextItem,'sequence'>; sequence: string; score?: number };
/** Parsing at the boundary drops keys of earlier document shapes. */
const item = (row: ContextRow): ContextItem => ContextItemSchema.parse({...row.data,sequence:Number(row.sequence)});

export class ContextStore extends RegistryStore {
  async projectExchange(input: ProjectionInput): Promise<number> {
    return this.tx(async c => {
      const { binding,exchange } = input;
      // Serialize publication through commit per owner: sequence allocation cannot overtake an uncommitted earlier publication.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`context-publication:${binding.ownerId}`]);
      const stored = (await c.query<{data:SessionBinding}>('SELECT data FROM bindings WHERE id=$1 FOR UPDATE', [binding.id])).rows[0]?.data;
      if (!stored) return fail('INVALID_ARCHIVE_BINDING', 'Archive binding is unavailable', 403);
      if (fingerprint(stored) !== fingerprint(binding) || exchange.agent !== stored.agent || exchange.sessionId !== stored.gatewaySessionId) return fail('INVALID_ARCHIVE_BINDING', 'Archive identity does not match its stored binding', 403);
      const p: Principal = {ownerId:stored.ownerId,subjectId:stored.sourceId ?? 'archive',admin:true};
      await this.threadAccess(c,p,stored.threadId);
      if (stored.sourceId && !(await this.resource(c,p,stored.sourceId)).enabled) fail('RESOURCE_DISABLED', 'Source is disabled', 403);
      let imported = 0;
      const ordinals = new Set<number>();
      for (const part of input.parts) {
        if (!Number.isSafeInteger(part.ordinal) || part.ordinal < 0 || ordinals.has(part.ordinal)) fail('INVALID_ARCHIVE_PART', 'Archive part ordinals must be unique nonnegative integers');
        ordinals.add(part.ordinal);
        const archivePart = part.kind !== undefined || part.name !== undefined || part.cut !== undefined
          ? { ...(part.kind !== undefined ? {kind:part.kind} : {}), ...(part.name !== undefined ? {name:part.name} : {}), ...(part.cut !== undefined ? {cut:part.cut} : {}) } : undefined;
        const data = {id:id(),ownerId:stored.ownerId,threadId:stored.threadId,...(stored.sourceId?{sourceId:stored.sourceId}:{}),nativeSessionId:stored.nativeSessionId,archiveId:exchange.archiveId,role:part.role,text:part.text,occurredAt:exchange.occurredAt,cut:exchange.cut || (part.cut ?? 0)>0,metadata:{...exchange.metadata,archivePartOrdinal:part.ordinal,...(archivePart ? {archivePart} : {})}};
        const observed = exchange.metadata.timestampKind === 'observed' || exchange.metadata.occurrenceTime === 'unknown';
        const stableMetadata = Object.fromEntries(Object.entries(data.metadata).filter(([key]) => !['observedAt', 'captured'].includes(key)));
        const hash = fingerprint({role:part.role,text:part.text,...(observed ? {} : {occurredAt:exchange.occurredAt}),metadata:stableMetadata});
        const result = await c.query('INSERT INTO context(id,owner_id,thread_id,binding_id,archive_id,ordinal,text,data,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(binding_id,archive_id,ordinal) DO NOTHING RETURNING id', [data.id,data.ownerId,data.threadId,stored.id,data.archiveId,part.ordinal,part.text,data,hash]);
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
  /** Memory is owner-wide: any valid grant of the owner reads it. Only a disabled thread hides its own evidence. */
  async listContext(principal: Principal, after: number, limit: number): Promise<ContextPage> {
    bounded(limit,100); bounded(after,Number.MAX_SAFE_INTEGER,0);
    return this.tx(async c => {
      const result = await c.query<ContextRow>('SELECT c.data,c.sequence FROM context c JOIN resources t ON t.id=c.thread_id WHERE c.owner_id=$1 AND c.sequence>$2 AND (t.data->>\'enabled\')::boolean ORDER BY c.sequence LIMIT $3', [principal.ownerId,after,limit+1]);
      const items = result.rows.slice(0,limit).map(item);
      return {items,cursor:items.at(-1)?.sequence ?? after,hasMore:result.rows.length>limit};
    });
  }
  async recentContext(principal:Principal,limit:number):Promise<ContextItem[]>{
    bounded(limit,50);return this.tx(async c=>{
      if(principal.grantId){
        const live=(await c.query<{principal:Principal}>('SELECT principal FROM tokens WHERE id=$1 AND revoked=false',[principal.grantId])).rows[0]?.principal;
        if(!live||live.ownerId!==principal.ownerId||live.subjectId!==principal.subjectId)return fail('FORBIDDEN','The submitting grant was revoked',403);
        const subject=await c.query('SELECT id FROM resources WHERE id=$1 AND owner_id=$2',[live.subjectId,live.ownerId]);
        if(subject.rowCount)await this.activeAncestry(c,live,live.subjectId);
      }
      const result=await c.query<ContextRow>('SELECT c.data,c.sequence FROM context c JOIN resources t ON t.id=c.thread_id WHERE c.owner_id=$1 AND (t.data->>\'enabled\')::boolean ORDER BY c.sequence DESC LIMIT $2',[principal.ownerId,limit]);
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
      if (!(await this.resource(c,principal,center.threadId)).enabled) fail('RESOURCE_DISABLED', 'Thread is disabled', 403);
      const params = [principal.ownerId,center.threadId,center.sequence,neighbors];
      const before = await c.query<ContextRow>('SELECT data,sequence FROM context WHERE owner_id=$1 AND thread_id=$2 AND sequence<$3 ORDER BY sequence DESC LIMIT $4',params);
      const after = await c.query<ContextRow>('SELECT data,sequence FROM context WHERE owner_id=$1 AND thread_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4',params);
      return [...before.rows.reverse().map(item),center,...after.rows.map(item)];
    });
  }
  /**
   * Word search over the whole archive. Ranking costs a detoast per match, so a very common term is ranked among its
   * latest RANK_CANDIDATES matches rather than all of them. CJK text has no word breaks, so it is matched as a substring.
   */
  async searchLexical(principal: Principal, query: string, limit: number): Promise<SearchHit[]> {
    bounded(limit,50);
    return this.tx(async c => {
      if (hasCjk(query)) {
        await c.query('SET LOCAL enable_seqscan = off');
        if (!hasTrigramKey(query)) {
          // pg_trgm cannot extract a GIN key from 1-2 char CJK patterns without flanking delimiters;
          // scanning all archived rows would detoast the entire corpus and exceed statement_timeout.
          const result = await c.query<ContextRow>(`WITH recent_window AS NOT MATERIALIZED (
            SELECT c.id,c.sequence,c.text FROM context c JOIN resources t ON t.id=c.thread_id
            WHERE c.owner_id=$1 AND (t.data->>'enabled')::boolean
            ORDER BY c.sequence DESC LIMIT $4
          ), matched AS MATERIALIZED (
            SELECT w.id,w.sequence FROM recent_window w WHERE w.text ILIKE $2 ORDER BY w.sequence DESC LIMIT $3
          ) SELECT c.data,m.sequence,0::real AS score FROM matched m JOIN context c ON c.id=m.id ORDER BY m.sequence DESC`, [principal.ownerId,substringPattern(query),limit,RECENT_LEXICAL_WINDOW]);
          return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['lexical']}));
        }
        const result = await c.query<ContextRow>(`SELECT c.data,c.sequence,0::real AS score FROM context c JOIN resources t ON t.id=c.thread_id
          WHERE c.owner_id=$1 AND (t.data->>'enabled')::boolean AND c.text ILIKE $2 ORDER BY c.sequence DESC LIMIT $3`, [principal.ownerId,substringPattern(query),limit]);
        return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['lexical']}));
      }
      const shape = await c.query<{empty:boolean}>(`SELECT numnode(websearch_to_tsquery('simple',$1))=0 OR querytree(websearch_to_tsquery('simple',$1))='T' AS empty`, [query]);
      if (shape.rows[0]!.empty) return [];
      const candidateLimit = lexicalCandidateLimit(limit);
      await c.query('SET LOCAL enable_seqscan = off');
      // High-frequency tokens ("0", "the") match tens/hundreds of thousands of rows, causing
      // full GIN bitmap heap scans to exceed statement_timeout. When the newest window already
      // contains candidateLimit matches, those are mathematically the exact newest matches.
      const recent = await c.query<{ id: string }>(`WITH q AS (SELECT websearch_to_tsquery('simple',$1) AS tsq),
        recent_window AS NOT MATERIALIZED (
          SELECT c.id,c.sequence,c.search_document FROM context c JOIN resources t ON t.id=c.thread_id
          WHERE c.owner_id=$2 AND (t.data->>'enabled')::boolean
          ORDER BY c.sequence DESC LIMIT $4
        )
        SELECT w.id FROM recent_window w, q WHERE w.search_document @@ q.tsq
        ORDER BY w.sequence DESC LIMIT $3`, [query, principal.ownerId, candidateLimit, RECENT_LEXICAL_WINDOW]);
      if (recent.rows.length >= candidateLimit) {
        const result = await c.query<ContextRow>(`WITH q AS (SELECT websearch_to_tsquery('simple',$1) AS tsq),
          ranked AS MATERIALIZED (
            SELECT c.id,c.sequence,ts_rank_cd(c.search_document,q.tsq) AS score FROM context c, q
            WHERE c.id = ANY($2::text[])
            ORDER BY score DESC,c.sequence DESC LIMIT $3
          ) SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`, [query, recent.rows.map(row => row.id), limit]);
        return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['lexical']}));
      }
      const result = await c.query<ContextRow>(`WITH q AS (SELECT websearch_to_tsquery('simple',$1) AS tsq),
        candidates AS MATERIALIZED (
          SELECT c.id,c.sequence FROM context c JOIN resources t ON t.id=c.thread_id, q
          WHERE c.owner_id=$2 AND (t.data->>'enabled')::boolean AND c.search_document @@ q.tsq
          ORDER BY c.sequence DESC LIMIT $4
        ), ranked AS MATERIALIZED (
          SELECT c.id,k.sequence,ts_rank_cd(c.search_document,q.tsq) AS score FROM candidates k JOIN context c ON c.id=k.id, q
          ORDER BY score DESC,k.sequence DESC LIMIT $3
        ) SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`, [query,principal.ownerId,limit,candidateLimit]);
      return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['lexical']}));
    });
  }
  async searchVector(principal: Principal, vector: number[], model: string, limit: number): Promise<SearchHit[]> {
    requireVector(vector); bounded(limit,50);
    const vectorLimit = vectorCandidateLimit(limit);
    const hitLimit = vectorHitLimit(limit);
    const literal = JSON.stringify(vector);
    return this.tx(async c => {
      // Score distinct vectors via HNSW top-K for 768-dim Gemma vectors (re-ranked with exact float32 cosine),
      // collapse chunks to their best score per parent, and fetch wide context payloads only after the final limit.
      const useHnsw = vector.length === 768;
      await c.query('SET LOCAL enable_seqscan = off');
      if (useHnsw) {
        await c.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
        await c.query("SELECT set_config('hnsw.ef_search', $1, true)", [String(Math.min(400, Math.max(vectorLimit * 2, 80)))]);
      }
      const orderExpr = useHnsw ? '(v.value::halfvec(768)) <=> $4::halfvec(768)' : 'v.value <=> $4::vector';
      const dimClause = useHnsw ? 'v.dimensions=768' : 'v.dimensions=$3';
      const result = await c.query<ContextRow>(`WITH scores AS MATERIALIZED (
        SELECT v.digest,1-(v.value <=> $4::vector) AS score FROM embedding_vectors v
        WHERE v.model=$2 AND ${dimClause}
        ORDER BY ${orderExpr}
        LIMIT $7
      ), hits AS MATERIALIZED (
        SELECT e.context_id,max(s.score) AS score FROM scores s JOIN embedding_chunks e ON e.model=$2 AND e.digest=s.digest GROUP BY e.context_id
      ), bounded_hits AS MATERIALIZED (
        SELECT context_id,score FROM hits ORDER BY score DESC LIMIT $8
      ), scored AS MATERIALIZED (
        SELECT c.id,c.sequence,h.score
        FROM bounded_hits h JOIN embedding_indexes i ON i.context_id=h.context_id AND i.model=$2
        JOIN context c ON c.id=h.context_id JOIN resources t ON t.id=c.thread_id
        WHERE c.owner_id=$1 AND (t.data->>'enabled')::boolean AND i.index_version=$6 AND i.source_fingerprint=c.fingerprint
        UNION ALL
        SELECT c.id,c.sequence,1-(e.value <=> $4::vector) AS score
        FROM embeddings e JOIN context c ON c.id=e.context_id JOIN resources t ON t.id=c.thread_id
        WHERE c.owner_id=$1 AND e.model=$2 AND e.dimensions=$3 AND (t.data->>'enabled')::boolean
          AND NOT EXISTS(SELECT 1 FROM embedding_indexes i WHERE i.context_id=c.id AND i.model=$2)
      ), ranked AS MATERIALIZED (SELECT id,sequence,score FROM scored ORDER BY score DESC,sequence DESC LIMIT $5)
      SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`, [principal.ownerId,model,vector.length,literal,limit,EMBEDDING_INDEX_VERSION,vectorLimit,hitLimit]);
      if (result.rows.length < limit) {
        // Minority-owner or disabled-thread safeguard: if either top-K vector or parent-hit cap could have
        // truncated eligible parents, re-score this owner's eligible digests directly when bounded.
        const capped = await c.query<{ capped: boolean }>(`SELECT
          (SELECT count(*) FROM (SELECT 1 FROM embedding_vectors WHERE model=$1 AND dimensions=$2 LIMIT $3) x) >= $3
          OR (SELECT count(*) FROM (SELECT 1 FROM embedding_chunks WHERE model=$1 LIMIT $4) y) >= $4 AS capped`, [model, vector.length, vectorLimit, hitLimit]);
        if (capped.rows[0]!.capped) {
          const ownerScope = await c.query<{ n: string }>(`SELECT count(*) AS n FROM (
            SELECT 1 FROM context c JOIN resources t ON t.id=c.thread_id
            JOIN embedding_indexes i ON i.context_id=c.id AND i.model=$2 AND i.index_version=$3 AND i.source_fingerprint=c.fingerprint
            WHERE c.owner_id=$1 AND (t.data->>'enabled')::boolean
            LIMIT $4
          ) x`, [principal.ownerId, model, EMBEDDING_INDEX_VERSION, FALLBACK_OWNER_ITEM_LIMIT + 1]);
          if (Number(ownerScope.rows[0]!.n) > FALLBACK_OWNER_ITEM_LIMIT) {
            return result.rows.map(row=>({item:item(row),score:Number(row.score),methods:['semantic']}));
          }
          const fallback = await c.query<ContextRow>(`WITH owner_digests AS MATERIALIZED (
            SELECT DISTINCT e.digest
            FROM context c JOIN resources t ON t.id=c.thread_id
            JOIN embedding_indexes i ON i.context_id=c.id AND i.model=$2 AND i.index_version=$6 AND i.source_fingerprint=c.fingerprint
            JOIN embedding_chunks e ON e.context_id=c.id AND e.model=$2
            WHERE c.owner_id=$1 AND (t.data->>'enabled')::boolean
          ), scores AS MATERIALIZED (
            SELECT v.digest,1-(v.value <=> $4::vector) AS score
            FROM owner_digests d JOIN embedding_vectors v ON v.model=$2 AND v.digest=d.digest
            WHERE v.dimensions=$3
          ), hits AS MATERIALIZED (
            SELECT e.context_id,max(s.score) AS score FROM scores s JOIN embedding_chunks e ON e.model=$2 AND e.digest=s.digest GROUP BY e.context_id
          ), scored AS MATERIALIZED (
            SELECT c.id,c.sequence,h.score
            FROM hits h JOIN embedding_indexes i ON i.context_id=h.context_id AND i.model=$2
            JOIN context c ON c.id=h.context_id JOIN resources t ON t.id=c.thread_id
            WHERE c.owner_id=$1 AND (t.data->>'enabled')::boolean AND i.index_version=$6 AND i.source_fingerprint=c.fingerprint
            UNION ALL
            SELECT c.id,c.sequence,1-(e.value <=> $4::vector) AS score
            FROM embeddings e JOIN context c ON c.id=e.context_id JOIN resources t ON t.id=c.thread_id
            WHERE c.owner_id=$1 AND e.model=$2 AND e.dimensions=$3 AND (t.data->>'enabled')::boolean
              AND NOT EXISTS(SELECT 1 FROM embedding_indexes i WHERE i.context_id=c.id AND i.model=$2)
          ), ranked AS MATERIALIZED (SELECT id,sequence,score FROM scored ORDER BY score DESC,sequence DESC LIMIT $5)
          SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`, [principal.ownerId,model,vector.length,literal,limit,EMBEDDING_INDEX_VERSION]);
          return fallback.rows.map(row=>({item:item(row),score:Number(row.score),methods:['semantic']}));
        }
      }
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
      for (const chunk of chunks) await c.query(`WITH vector AS (INSERT INTO embedding_vectors(model,digest,dimensions,value)
          VALUES($2,md5($7::vector::text),$6,$7::vector) ON CONFLICT DO NOTHING)
        INSERT INTO embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,digest)
        VALUES($1,$2,$3,$4,$5,$6,md5($7::vector::text))`,[contextId,model,chunk.ordinal,chunk.start,chunk.end,dimensions,JSON.stringify(chunk.vector)]);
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
  async embeddingStatus(principal: Principal, model: string): Promise<{model:string;total:number;indexed:number;pending:number;failed:number}> {
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    return this.tx(async c => {
      const rows = await c.query<{total:string;indexed:string;failed:string}>(`SELECT count(*) AS total,
        count(*) FILTER(WHERE i.context_id IS NOT NULL) AS indexed,
        count(*) FILTER(WHERE i.context_id IS NULL AND j.error_code IS NOT NULL AND (j.model IS NULL OR j.model=$2)) AS failed
        FROM context c LEFT JOIN embedding_indexes i ON i.context_id=c.id AND i.model=$2 AND i.index_version=$3 AND i.source_fingerprint=c.fingerprint
        LEFT JOIN embedding_jobs j ON j.context_id=c.id WHERE c.owner_id=$1`,[principal.ownerId,model,EMBEDDING_INDEX_VERSION]);
      const total = Number(rows.rows[0]!.total), indexed = Number(rows.rows[0]!.indexed), failed = Number(rows.rows[0]!.failed);
      return {model,total,indexed,pending:total-indexed-failed,failed};
    });
  }
  async requeueEmbeddings(principal: Principal, model: string): Promise<number> {
    if (!model.trim()) fail('INVALID_MODEL', 'Pinned embedding model marker is required');
    return this.tx(async c => {
      await c.query(`DELETE FROM embedding_indexes WHERE model=$2 AND context_id IN(SELECT id FROM context WHERE owner_id=$1)`,[principal.ownerId,model]);
      await c.query(`DELETE FROM embeddings WHERE model=$2 AND context_id IN(SELECT id FROM context WHERE owner_id=$1)`,[principal.ownerId,model]);
      const result = await c.query(`INSERT INTO embedding_jobs(context_id,model)
        SELECT id,$2 FROM context WHERE owner_id=$1
        ON CONFLICT(context_id) DO UPDATE SET model=EXCLUDED.model,attempts=0,error_code=NULL,next_attempt_at=now()`,[principal.ownerId,model]);
      return result.rowCount ?? 0;
    });
  }
  async getCursor(principal: Principal, consumer: string): Promise<number> {
    return this.tx(async c => {
      const result = await c.query<{sequence:string}>('SELECT sequence FROM cursors WHERE owner_id=$1 AND subject_id=$2 AND consumer=$3',[principal.ownerId,principal.subjectId,consumer]);
      return Number(result.rows[0]?.sequence ?? 0);
    });
  }
  async ackCursor(principal: Principal, consumer: string, through: number): Promise<number> {
    bounded(through,Number.MAX_SAFE_INTEGER,0);
    if (!consumer.trim() || consumer.length>256) fail('INVALID_CONSUMER', 'A consumer identifier is required');
    return this.tx(async c => {
      if (through>0) {
        const exists = await c.query('SELECT 1 FROM context WHERE owner_id=$1 AND sequence=$2',[principal.ownerId,through]);
        if (!exists.rowCount) fail('INVALID_CURSOR', 'Cursor must identify committed context');
      }
      const result = await c.query<{sequence:string}>('INSERT INTO cursors(owner_id,subject_id,consumer,sequence) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,subject_id,consumer) DO UPDATE SET sequence=GREATEST(cursors.sequence,EXCLUDED.sequence) RETURNING sequence',[principal.ownerId,principal.subjectId,consumer,through]);
      return Number(result.rows[0]!.sequence);
    });
  }
}
