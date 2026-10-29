import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {PostgresStore} from '../dist/infrastructure/postgres/store.js';
import {AnywhereService} from '../dist/application/service.js';
import {GemmaEmbeddings} from '../dist/infrastructure/embeddings/gemma.js';

const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const env={};
for(const line of (await readFile(`${root}/private/core.env`,'utf8')).split('\n')){
 if(!line||line.startsWith('#'))continue;
 const index=line.indexOf('=');
 assert.ok(index>0,'Invalid protected environment entry');
 env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');
}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL,connectionTimeoutMillis:10000});
try{
 const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA});
 const scope=await store.resolveSocialScope({connectionId:'f3a11758-d45b-4f5b-97dd-91aa026b1727',platform:'telegram',senderId:'7575867154',chatId:'7575867154'});
 assert.equal(scope.principal.admin,false);
 assert.equal(scope.principal.projectIds.length,7);
 const embeddings=new GemmaEmbeddings({endpoint:env.GEMMA_EMBEDDINGS_URL,model:env.GEMMA_MODEL,dimensions:Number(env.GEMMA_DIMENSIONS),apiKey:env.GEMMA_API_KEY});
 const service=new AnywhereService({store,embeddings});
 const query='我的求职进度怎么样了';
 const lexical=[];
 for(let iteration=0;iteration<3;iteration++){
  const started=Date.now();
  const hits=await store.searchLexical(scope.principal,query,undefined,8);
  assert.ok(hits.length,'Expected retained matching evidence');
  assert.ok(hits.every(hit=>scope.principal.projectIds.includes(hit.item.projectId)));
  lexical.push({milliseconds:Date.now()-started,hits:hits.length});
 }
 const started=Date.now();
 const result=await service.search(scope.principal,{query,mode:'hybrid',limit:8});
 assert.equal(result.semantic,'ready');
 assert.ok(result.hits.some(hit=>hit.methods.includes('semantic')),'Real Gemma evidence is missing');
 assert.ok(result.hits.every(hit=>scope.principal.projectIds.includes(hit.item.projectId)));
 const settings=(await pool.query("SELECT current_setting('enable_seqscan') AS seqscan")).rows[0];
 assert.equal(settings.seqscan,'on','Search tuning leaked outside its transaction');
 console.log(JSON.stringify({scope:{admin:false,projects:scope.principal.projectIds.length},query,lexical,hybrid:{milliseconds:Date.now()-started,semantic:result.semantic,hits:result.hits.length,methods:[...new Set(result.hits.flatMap(hit=>hit.methods))]},model:embeddings.model,globalSequentialScan:settings.seqscan}));
}catch(error){
 console.error(JSON.stringify({error:'Memory retrieval verification failed',code:typeof error?.code==='string'?error.code:'VERIFICATION_FAILED'}));
 process.exitCode=1;
}finally{await pool.end();}
