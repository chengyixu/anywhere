import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {PostgresStore} from './dist/infrastructure/postgres/store.js';
const env={};
for(const line of(await readFile('/opt/anywhere/private/core.env','utf8')).split('\n')){if(!line||line.startsWith('#'))continue;const index=line.indexOf('=');env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL,connectionTimeoutMillis:10000});
try{
 const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA});
 const run=(await pool.query(`SELECT data FROM ${store.schema}.runs WHERE id=$1`,['3c72b9d4-a1a9-4e35-bf4e-b5f5248f9fea'])).rows[0].data;
 const principal=await store.authorizeRun(run.id),query=run.input.slice(0,4000);
 const shape=await pool.query(`SELECT numnode(websearch_to_tsquery('simple',$1)) AS nodes, cardinality(show_trgm($1)) AS trigrams`,[query]);
 const pattern=`'%'||replace(replace(replace($1,'\\','\\\\'),'%','\\%'),'_','\\_')||'%'`;
 const normalized=query.replace(/^\\s*[-•–]\\s+/gmu,'');
 console.log(JSON.stringify({inputCharacters:query.length,originalShape:shape.rows[0],normalizedShape:(await pool.query(`SELECT numnode(websearch_to_tsquery('simple',$1)) AS nodes,cardinality(show_trgm($1)) AS trigrams,websearch_to_tsquery('simple',$1)::text AS ts`,[normalized])).rows[0]}));
 for(const [label,q] of [['original',query],['bullet-stripped',normalized]]){
  for(const[name,predicate]of [['fts',`c.search_document @@ websearch_to_tsquery('simple',$1)`],['similarity','c.text % $1'],['substring',`c.text ILIKE '%'||replace(replace(replace($1,'\\\\','\\\\\\\\'),'%','\\\\%'),'_','\\\\_')||'%'`]]){
   const client=await pool.connect(),start=Date.now();let result;
   try{
    await client.query('BEGIN READ ONLY');await client.query(`SET LOCAL search_path TO ${store.schema},public`);await client.query("SET LOCAL statement_timeout='10s'");await client.query('SET LOCAL enable_seqscan=off');
    const r=await client.query(`SELECT count(*)::text AS matches FROM context c JOIN resources p ON p.id=c.project_id WHERE c.owner_id=$2 AND ($3 OR c.project_id=ANY($4::text[])) AND (p.data->>'enabled')::boolean AND ${predicate}`,[q,principal.ownerId,principal.admin,principal.projectIds]);result={matches:r.rows[0].matches};
   }catch(e){result={code:e.code??'unknown'};}
   finally{await client.query('ROLLBACK').catch(()=>{});client.release();}
   console.log(JSON.stringify({label,branch:name,milliseconds:Date.now()-start,...result}));
  }
 }
}catch(error){console.error(JSON.stringify({error:'WeChat branch profile failed',code:error.code??'unclassified'}));process.exitCode=1;}
finally{await pool.end();}
