import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {PostgresStore} from '../dist/infrastructure/postgres/store.js';
import {GemmaEmbeddings} from '../dist/infrastructure/embeddings/gemma.js';
import {EMBEDDING_INDEX_VERSION} from '../dist/infrastructure/embeddings/index-version.js';
const env={};for(const line of(await readFile('/opt/anywhere/private/core.env','utf8')).split('\n')){if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');assert.ok(i>0);env[line.slice(0,i)]=line.slice(i+1).replace(/\r$/,'');}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL,connectionTimeoutMillis:10000});
const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA});
function summarize(plan){const nodes=[];function visit(node){nodes.push({node:node['Node Type'],relation:node['Relation Name'],index:node['Index Name'],rows:node['Actual Rows'],plannedRows:node['Plan Rows'],width:node['Plan Width'],milliseconds:node['Actual Total Time'],sortMethod:node['Sort Method'],sortSpace:node['Sort Space Used'],sortSpaceType:node['Sort Space Type'],tempRead:node['Temp Read Blocks'],tempWritten:node['Temp Written Blocks'],filter:node['Filter']?'present':undefined});for(const next of node.Plans??[])visit(next);}visit(plan.Plan);return {executionMs:plan['Execution Time'],planningMs:plan['Planning Time'],jit:plan.JIT,nodes};}
try{
 const runId=process.argv[2];assert.match(runId,/^[a-f0-9-]{36}$/);
 const run=(await pool.query(`SELECT data FROM ${store.schema}.runs WHERE id=$1`,[runId])).rows[0].data;
 const p=await store.authorizeRun(runId),query=run.input.slice(0,4000);
 const embed=new GemmaEmbeddings({endpoint:env.GEMMA_EMBEDDINGS_URL,model:env.GEMMA_MODEL,dimensions:Number(env.GEMMA_DIMENSIONS),apiKey:env.GEMMA_API_KEY});
 const vectors=await embed.embed([query],'query');
 const vectorParams=[p.ownerId,p.admin,p.projectIds,null,embed.model,vectors[0].length,JSON.stringify(vectors[0]),8,EMBEDDING_INDEX_VERSION];
 const lexicalParams=[query,p.ownerId,p.admin,p.projectIds,null,8];
 const compiled=await readFile(new URL('../dist/infrastructure/postgres/context.js',import.meta.url),'utf8');
 const lexical=/const result = await c.query\(`(SELECT c.data,c.sequence,[\s\S]*?)`, \[query,/.exec(compiled)?.[1];
 const semantic=/const result = await c.query\(`(WITH allowed AS MATERIALIZED[\s\S]*?)`, \[principal.ownerId,/.exec(compiled)?.[1];
 assert.ok(lexical&&semantic,'Deployed query capture failed');
 const lateVector=semantic.replaceAll('c.id,c.data,c.sequence,e.value','c.id,c.sequence,e.value').replace('SELECT id,data,sequence,1-','SELECT id,sequence,1-').replace('parents AS (SELECT DISTINCT ON(id) data,sequence,score FROM scored ORDER BY id,score DESC)\n      SELECT data,sequence,score FROM parents ORDER BY score DESC,sequence DESC LIMIT $8','parents AS (SELECT id,sequence,max(score) AS score FROM scored GROUP BY id,sequence),\n      ranked AS MATERIALIZED (SELECT id,sequence,score FROM parents ORDER BY score DESC,sequence DESC LIMIT $8)\n      SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC');
 assert.notEqual(lateVector,semantic);
 const lateLexical=`WITH ranked AS MATERIALIZED (${lexical.replace('SELECT c.data,c.sequence,','SELECT c.id,c.sequence,')}) SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`;
 const scoreEarly=lateVector.replaceAll('c.id,c.sequence,e.value','c.id,c.sequence,1-(e.value <=> $7::vector) AS score').replace('scored AS (SELECT id,sequence,1-(value <=> $7::vector) AS score FROM allowed)','scored AS (SELECT id,sequence,score FROM allowed)');
 const scopedVector=`WITH authorized AS MATERIALIZED (SELECT c.id,c.sequence,c.fingerprint FROM context c JOIN resources p ON p.id=c.project_id WHERE c.owner_id=$1 AND ($2 OR c.project_id=ANY($3::text[])) AND ($4::text IS NULL OR c.project_id=$4) AND (p.data->>'enabled')::boolean), scored AS MATERIALIZED (SELECT a.id,a.sequence,CASE WHEN e.model=$5 AND e.dimensions=$6 AND i.index_version=$9 AND i.source_fingerprint=a.fingerprint THEN 1-(e.value <=> $7::vector) END AS score FROM embedding_chunks e JOIN embedding_indexes i ON i.context_id=e.context_id AND i.model=e.model JOIN authorized a ON a.id=e.context_id WHERE e.model=$5 AND e.dimensions=$6 UNION ALL SELECT a.id,a.sequence,CASE WHEN e.model=$5 AND e.dimensions=$6 THEN 1-(e.value <=> $7::vector) END AS score FROM embeddings e JOIN authorized a ON a.id=e.context_id WHERE e.model=$5 AND e.dimensions=$6 AND NOT EXISTS(SELECT 1 FROM embedding_indexes i WHERE i.context_id=e.context_id AND i.model=$5)), parents AS (SELECT id,sequence,max(score) AS score FROM scored WHERE score IS NOT NULL GROUP BY id,sequence), ranked AS MATERIALIZED (SELECT id,sequence,score FROM parents ORDER BY score DESC,sequence DESC LIMIT $8) SELECT c.data,r.sequence,r.score FROM ranked r JOIN context c ON c.id=r.id ORDER BY r.score DESC,r.sequence DESC`;
 const client=await pool.connect();
 try{
  await client.query('BEGIN READ ONLY');await client.query(`SET LOCAL search_path TO ${store.schema},public`);await client.query("SET LOCAL statement_timeout='10s'");await client.query('SET LOCAL jit=off');await client.query('SET LOCAL enable_nestloop=off');
  for(const [name,sql,params,analyze]of [['score-early-vector-hash',scoreEarly,vectorParams,true]]){
   await client.query('SAVEPOINT probe');
   try{if(name.includes('lexical'))await client.query('SET LOCAL enable_seqscan=off');const started=Date.now();const result=await client.query(`EXPLAIN (${analyze?'ANALYZE, BUFFERS, ':''}FORMAT JSON) ${sql}`,params);console.log(JSON.stringify({runId,name,milliseconds:Date.now()-started,plan:summarize(result.rows[0]['QUERY PLAN'][0])}));}
   catch(error){console.log(JSON.stringify({runId,name,code:error?.code??'unknown'}));}
   finally{await client.query('ROLLBACK TO SAVEPOINT probe');}
  }
 }finally{await client.query('ROLLBACK');client.release();}
}catch(error){console.error(JSON.stringify({error:'Read-only query profiling failed',code:error?.code??'unclassified'}));process.exitCode=1;}finally{await pool.end();}
