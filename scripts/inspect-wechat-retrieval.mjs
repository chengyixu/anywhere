import assert from 'node:assert/strict';
import{readFile}from'node:fs/promises';
import pg from'pg';
import{PostgresStore}from'../dist/infrastructure/postgres/store.js';
import{GemmaEmbeddings}from'../dist/infrastructure/embeddings/gemma.js';
import{EMBEDDING_INDEX_VERSION}from'../dist/infrastructure/embeddings/index-version.js';
const ids=process.argv.slice(2);assert.ok(ids.length===1&&/^[a-f0-9-]{36}$/.test(ids[0]));
const env={};for(const line of(await readFile('/opt/anywhere/private/core.env','utf8')).split('\n')){if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');assert.ok(i>0);env[line.slice(0,i)]=line.slice(i+1).replace(/\r$/,'');}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL,connectionTimeoutMillis:10000});
const safe=e=>typeof e?.code==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(e.code)?e.code:'UNCLASSIFIED';
try{
 const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA}),row=(await pool.query(`SELECT data FROM ${store.schema}.runs WHERE id=$1`,ids)).rows[0];assert.ok(row,'Run not found');const run=row.data,p=await store.authorizeRun(run.id),q=run.input.slice(0,4000),results={id:run.id,state:run.state,createdAt:run.createdAt,updatedAt:run.updatedAt,inputCharacters:q.length,scope:{projects:p.projectIds.length,admin:p.admin}};
 const probe=async(name,operation)=>{const start=Date.now();try{results[name]={state:'ready',milliseconds:Date.now()-start,...await operation()};}catch(error){results[name]={state:'unavailable',milliseconds:Date.now()-start,code:safe(error)};}};
 await probe('lexical',async()=>({hits:(await store.searchLexical(p,q,undefined,8)).length}));
 const gemma=new GemmaEmbeddings({endpoint:env.GEMMA_EMBEDDINGS_URL,model:env.GEMMA_MODEL,dimensions:Number(env.GEMMA_DIMENSIONS),apiKey:env.GEMMA_API_KEY});let vector;
 await probe('embedding',async()=>{const v=await gemma.embed([q],'query');assert.ok(v[0]);vector=v[0];return{dimensions:vector.length};});
 if(vector)await probe('vector',async()=>({hits:(await store.searchVector(p,vector,gemma.model,undefined,8)).length}));else results.vector={state:'not_attempted'};
 const total=await pool.query(`SELECT count(*)::text AS rows,count(*) FILTER(WHERE i.context_id IS NOT NULL)::text AS indexed,count(*) FILTER(WHERE j.error_code IS NOT NULL)::text AS failed FROM ${store.schema}.context c LEFT JOIN ${store.schema}.embedding_indexes i ON i.context_id=c.id AND i.model=$1 AND i.index_version=$2 AND i.source_fingerprint=c.fingerprint LEFT JOIN ${store.schema}.embedding_jobs j ON j.context_id=c.id WHERE c.project_id=ANY($3::text[])`,[gemma.model,EMBEDDING_INDEX_VERSION,p.projectIds]);results.corpus=total.rows[0];
 console.log(JSON.stringify(results));
}catch(error){console.error(JSON.stringify({error:'WeChat retrieval inspection failed',code:safe(error)}));process.exitCode=1;}finally{await pool.end();}
