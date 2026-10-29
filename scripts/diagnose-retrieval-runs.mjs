import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import pg from 'pg';
import {PostgresStore} from '../dist/infrastructure/postgres/store.js';
import {GemmaEmbeddings} from '../dist/infrastructure/embeddings/gemma.js';

// Read-only, explicit run diagnostics. Never submit or replay a run or fetch its input URL.
const ids=process.argv.slice(2);
assert.ok(ids.length>0&&ids.length<=2&&ids.every(id=>/^[a-f0-9-]{36}$/.test(id)),'Supply one or two exact run IDs');
const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const env={};
for(const line of(await readFile(`${root}/private/core.env`,'utf8')).split('\n')){
 if(!line||line.startsWith('#'))continue;
 const index=line.indexOf('=');assert.ok(index>0,'Invalid protected environment entry');
 env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');
}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL,connectionTimeoutMillis:10000});
function code(error){return typeof error?.code==='string'&&/^[a-zA-Z0-9_]{1,80}$/.test(error.code)?error.code:'UNCLASSIFIED';}
async function probe(operation){
 const started=Date.now();
 try{const result=await operation();return {state:'ready',milliseconds:Date.now()-started,...result};}
 catch(error){return {state:'unavailable',milliseconds:Date.now()-started,code:code(error)};}
}
try{
 const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA});
 const embeddings=env.GEMMA_EMBEDDINGS_URL&&env.GEMMA_MODEL?new GemmaEmbeddings({endpoint:env.GEMMA_EMBEDDINGS_URL,model:env.GEMMA_MODEL,dimensions:Number(env.GEMMA_DIMENSIONS),apiKey:env.GEMMA_API_KEY}):undefined;
 for(const id of ids){
  const row=(await pool.query(`SELECT data FROM ${store.schema}.runs WHERE id=$1`,[id])).rows[0];
  assert.ok(row,'Requested run not found');
  const run=row.data,principal=await store.authorizeRun(id),query=run.input.slice(0,4000);
  const lexical=await probe(async()=>({hits:(await store.searchLexical(principal,query,undefined,8)).length}));
  let vector;
  const embedding=await probe(async()=>{
   assert.ok(embeddings,'Semantic configuration missing');
   const vectors=await embeddings.embed([query],'query');
   assert.ok(vectors[0],'Query vector missing');vector=vectors[0];
   return {dimensions:vector.length};
  });
  const semantic=vector?await probe(async()=>({hits:(await store.searchVector(principal,vector,embeddings.model,undefined,8)).length})):{state:'not_attempted'};
  console.log(JSON.stringify({id,state:run.state,createdAt:run.createdAt,updatedAt:run.updatedAt,queryCharacters:query.length,querySha256:createHash('sha256').update(query).digest('hex'),inputKind:/^https?:\/\//.test(query)?'url':/^[\p{P}\p{S}\s]+$/u.test(query)?'punctuation':'text',scope:{admin:principal.admin,projects:principal.projectIds.length},lexical,embedding,semantic}));
 }
}catch(error){console.error(JSON.stringify({error:'Read-only run diagnosis failed',code:code(error)}));process.exitCode=1;}
finally{await pool.end();}
