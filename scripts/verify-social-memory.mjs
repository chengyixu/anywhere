import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import pg from '../node_modules/pg/lib/index.js';
import {PostgresStore} from '../dist/infrastructure/postgres/store.js';
import {AnywhereService} from '../dist/application/service.js';
import {GemmaEmbeddings} from '../dist/infrastructure/embeddings/gemma.js';

const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const env={};
for(const line of (await readFile(`${root}/private/core.env`,'utf8')).split('\n')){
  if(!line||line.startsWith('#'))continue;
  const index=line.indexOf('=');
  env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');
}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL});
try{
  const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA});
  const bindingId='c8e118e3-1140-459c-a6c0-d2c8f332368f';
  const schema=store.schema;
  assert.match(schema,/^"[a-z][a-z0-9_]{0,62}"$/);
  const {rows}=await pool.query(`SELECT data FROM ${schema}.resources WHERE id=$1`,[bindingId]);
  const binding=rows[0].data;
  const input={...binding.config,platform:'wechat'};
  const scope=await store.resolveSocialScope(input);
  assert.equal(scope.principal.admin,false);
  assert.equal(scope.principal.subjectId,bindingId);
  assert.equal(binding.config.execution.mode,'work');
  assert.equal(binding.config.execution.targetId,undefined);
  assert.equal(scope.principal.projectIds.length,7);
  const embeddings=new GemmaEmbeddings({endpoint:env.GEMMA_EMBEDDINGS_URL,model:env.GEMMA_MODEL,dimensions:Number(env.GEMMA_DIMENSIONS),apiKey:env.GEMMA_API_KEY});
  const service=new AnywhereService({store,embeddings});
  const projects=['0927a55a-dfef-4a33-8da3-2bfe52f50c68','a7135c22-104c-478c-aae3-548847381df2','5be846ca-0e28-4e3c-847d-3d25ff4ab21e','85c56424-4977-4e1b-b57c-43333da44920'];
  const coverage=[];
  for(const projectId of projects){
    const recent=await store.recentContext(scope.principal,[projectId],1);
    assert.equal(recent.length,1);
    const center=recent[0];
    const fetched=await store.fetchContext(scope.principal,center.id,0);
    assert.equal(fetched[0].id,center.id);
    const phrase=center.text.trim().slice(0,Math.min(80,center.text.trim().length));
    const hits=await store.searchLexical(scope.principal,phrase,projectId,5);
    assert.ok(hits.some(hit=>hit.item.id===center.id));
    coverage.push({projectId,evidenceId:center.id,cut:center.cut});
  }
  const semantic=await service.search(scope.principal,{query:'远程 Pi 从核心记忆检索历史并执行工作',projectId:projects[0],limit:5,mode:'semantic'});
  assert.ok(semantic.hits.length);
  assert.ok(semantic.hits.every(hit=>hit.methods.includes('semantic')));
  const counts=await pool.query(`SELECT project_id,count(*)::integer AS items,count(*) FILTER(WHERE (data->>'cut')::boolean)::integer AS cut FROM ${schema}.context WHERE data->>'nativeSessionId'=ANY($1::text[]) GROUP BY project_id`,[['f32a8217-742d-4f9c-b2a9-aa173542b2ad','66992955-40e2-4a75-a7c3-72a3e8a5d416','d8a2d1db-5e04-4f53-bbd9-a952956dc87c','01a0bb23-0d92-71b1-8016-9c19029047e4','01a13c9e-e2a3-7327-b814-5cc854042725','01a0b940-bd87-711e-9527-b695b634ddde','01a0c757-5c37-7086-93fd-39950cb7ab88','01a13c14-747e-729c-b147-2b10cba3e174']]);
  console.log(JSON.stringify({wechat:{mode:'work',target:'remote Pi',memoryProjects:scope.principal.projectIds.length},coverage,semanticHits:semantic.hits.map(hit=>({id:hit.item.id,methods:hit.methods})),imported:counts.rows}));
}finally{await pool.end();}
