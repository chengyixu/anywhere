import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { migrate, PostgresStore, hashToken } from '../src/infrastructure/postgres/store.js';
import type { Principal, ResourceInput } from '../src/contracts/index.js';
import type { AgentRunner } from '../src/domain/ports.js';

const url=process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(url,'ANYWHERE_TEST_DATABASE_URL is required');
const admin:Principal={ownerId:'service-owner',subjectId:'service-admin',admin:true};
const input=(kind:ResourceInput['kind'],name:string,parentId?:string):ResourceInput=>({kind,name,...(parentId?{parentId}:{}),enabled:true,config:{},capabilities:[]});

/** Bind one gateway session the way the Magpie inventory ingestion does: a thread of its own plus its binding. */
async function ingest(store:PostgresStore,sessionId:string){const [ingested]=await store.ingestSessions(admin,[{agent:'pi',id:sessionId,signature:'s1'}]);return ingested!.binding;}

test('hosted worker persists answer, leaves binding to the Magpie inventory and recalls owner-wide',async()=>{
  const {AnywhereService}=await import('../src/application/service.js');
  const pool=new Pool({connectionString:url});const schema=`service_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    
    const thread=await store.createResource(admin,input('thread','Ideas'));
    const agent:AgentRunner={async run(run,tools){assert.equal(run.input,'phone thought');assert.deepEqual((await tools.search('unrelated')).hits,[]);return 'The shared idea is preserved.';}};
    const service=new AnywhereService({store,magpieContext:{async search(){throw new Error('unused');},async read(){throw new Error('unused');}},magpieOwnerId:admin.ownerId,agent,history:{async list(){return{sessions:[],limit:5000 as const,possiblyTruncated:false};}}});
    const run=await service.createRun(admin,{threadId:thread.id,input:'phone thought',requestId:'request-1',mode:'discuss'});
    assert.equal(run.state,'queued');assert.equal(await service.tick(),true);
    assert.equal((await service.getRun(admin,run.id)).output,'The shared idea is preserved.');
    const bindings=await store.listBindings(admin);assert.equal(bindings.length,0,'hosted Pi keeps its Magpie session identity; a binding exists only once the inventory reports the session');
    const search=await service.search(admin,{query:'idea',limit:12,mode:'hybrid'});
    assert.equal(search.semantic,'unavailable');assert.ok(search.notice);
    assert.equal((await service.health()).agent,'ready');
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('refreshArchives binds every gateway session to its own thread, rereads only changed text, and a disabled thread hides its evidence',async()=>{
  const {AnywhereService}=await import('../src/application/service.js');
  const pool=new Pool({connectionString:url});const schema=`refresh_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});await store.bootstrapToken(admin,hashToken('refresh-admin'),'refresh');
    let size=100;const reads:string[]=[];
    const session=(id:string,source:'gateway'|'native')=>({agent:'pi',id,key:`pi:${id}`,source,title:`Session ${id}`,retainedTextBytes:size});
    const service=new AnywhereService({store,
      history:{async list(){return{sessions:[session('s-one','gateway'),session('s-two','gateway'),session('n-native','native')],limit:5000 as const,possiblyTruncated:false};}},
      archive:{async read(binding){reads.push(binding.gatewaySessionId);return[{archiveId:`ex-${binding.gatewaySessionId}-${size}`,agent:binding.agent,sessionId:binding.gatewaySessionId,occurredAt:'2026-10-16T00:00:00Z',input:[{role:'user',text:`question in ${binding.gatewaySessionId}`}],output:[{role:'assistant',text:`indigo answer in ${binding.gatewaySessionId}`}],cut:false,metadata:{}}];}}});
    const first=await service.refreshArchives();assert.deepEqual(first.errors,[]);assert.equal(first.imported,4);
    const bindings=await store.listBindings(admin);assert.deepEqual(bindings.map(b=>b.gatewaySessionId).sort(),['s-one','s-two']);assert.notEqual(bindings[0]!.threadId,bindings[1]!.threadId);
    for(const binding of bindings){const thread=await store.getResource(admin,binding.threadId);assert.equal(thread.kind,'thread');assert.equal(thread.parentId,undefined);assert.equal(thread.name,`Session ${binding.gatewaySessionId}`);}
    assert.deepEqual(reads.sort(),['s-one','s-two']);
    assert.equal((await service.refreshArchives()).imported,0);assert.equal(reads.length,2,'unchanged sessions are not read again');
    size=200;assert.equal((await service.refreshArchives()).imported,4);assert.equal(reads.length,4,'a changed retained size triggers a reread');
    const two=bindings.find(b=>b.gatewaySessionId==='s-two')!;
    assert.equal((await service.search(admin,{query:'indigo',limit:12,mode:'lexical'})).hits.length,4);
    const thread=await store.getResource(admin,two.threadId);await store.updateResource(admin,thread.id,{enabled:false},thread.revision);
    const hits=(await service.search(admin,{query:'indigo',limit:12,mode:'lexical'})).hits;assert.ok(hits.length>0&&hits.every(hit=>hit.item.threadId!==two.threadId),'a disabled thread hides its evidence from owner-wide memory');
    assert.ok((await store.recentContext(admin,10)).every(item=>item.threadId!==two.threadId));
    assert.ok((await store.listContext(admin,0,50)).items.every(item=>item.threadId!==two.threadId));
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

for(const mode of ['discuss','work'] as const)test(`${mode} fetches core evidence and hosted Work needs no native runtime`,async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`shared_memory_${randomUUID().replaceAll('-','')}`;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const binding=await ingest(store,'desktop-session');
  await store.projectExchange({binding,exchange:{archiveId:'real-retained-evidence',agent:'pi',sessionId:binding.gatewaySessionId,occurredAt:'2026-10-16T00:00:00Z',input:[],output:[],cut:false,metadata:{}},parts:[{role:'user',text:'Project memory: the review color is indigo',ordinal:0}]});
  const phoneThread=await store.createResource(admin,input('thread','Phone conversation'));
  let called=false;const agent:AgentRunner={async run(run,tools){called=true;assert.equal(run.mode,mode);assert.equal(run.targetId,undefined);const {hits}=await tools.search('review color');assert.equal(hits[0]?.item.text,'Project memory: the review color is indigo');assert.equal((await tools.fetch(hits[0]!.item.id))[0]?.threadId,binding.threadId);return mode==='work'?'Created output from indigo evidence':'The review color is indigo';}};
  const service=new AnywhereService({store,magpieContext:{async search(){throw new Error('unused');},async read(){throw new Error('unused');}},magpieOwnerId:admin.ownerId,agent,history:{async list(){return{sessions:[],limit:5000 as const,possiblyTruncated:false};}}});const accepted=await service.createRun(admin,{threadId:phoneThread.id,input:'Use the retained review color',requestId:`hosted-${mode}`,mode});
  await service.tick();assert.equal(called,true);assert.equal((await service.getRun(admin,accepted.id)).state,'completed');assert.equal((await pool.query(`SELECT count(*)::int n FROM "${schema}".runtime_tasks`)).rows[0].n,0);
 }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('social owner memory is fetched live and run authorization is checked before later tool reads',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`social_memory_${randomUUID().replaceAll('-','')}`;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const thread=await store.createResource(admin,input('thread','Conversation'));
  const binding=await ingest(store,'social-evidence');
  await store.projectExchange({binding,exchange:{archiveId:'retained-social',agent:'pi',sessionId:binding.gatewaySessionId,occurredAt:'2026-10-16T00:00:00Z',input:[],output:[],cut:false,metadata:{}},parts:[{role:'user',text:'Remember the indigo review',ordinal:0}]});
  const connection=await store.createResource(admin,{...input('social','WeChat'),config:{platform:'wechat'}});
  const route=await store.bindSocial(admin,{connectionId:connection.id,senderId:'approved',chatId:'direct',threadId:thread.id,execution:{mode:'work'}});
  let called=false;
  const service=new AnywhereService({store,history:{async list(){return{sessions:[],limit:5000 as const,possiblyTruncated:false};}},magpieOwnerId:admin.ownerId,agent:{async run(_run,tools){called=true;assert.ok(tools.preparedMemory?.items.some(item=>item.text==='Remember the indigo review'));assert.deepEqual((await tools.search('indigo')).hits.map(hit=>hit.item.text),['Remember the indigo review']);assert.ok(tools.recent);assert.equal((await tools.recent())[0]?.text,'Remember the indigo review');await store.updateResource(admin,route.id,{enabled:false},route.revision);await assert.rejects(tools.fetch((await store.listContext(admin,0,1)).items[0]!.id));await assert.rejects(tools.recent());return 'grant removed';}}});
  const admission=await service.admitSocial({connectionId:connection.id,platform:'wechat',eventId:'social-memory',messageId:'m',senderId:'approved',chatId:'direct',text:'Use the review memory',occurredAt:'2026-10-16T00:00:00Z',replyState:{}});
  await service.tick();assert.equal(called,true);const result=await store.getRun(admin,admission.run.id);assert.equal(result.state,'completed',result.error);
 }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

for(const mode of ['discuss','work'] as const)test(`${mode} never dispatches after cancellation acknowledged during memory preparation`,async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_preparing_${randomUUID().replaceAll('-','')}`;
 let release!:()=>void;let entered!:()=>void;const preparing=new Promise<void>(resolve=>{entered=resolve;});const hold=new Promise<void>(resolve=>{release=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const thread=await store.createResource(admin,input('thread','Conversation'));
  const recent=store.recentContext.bind(store);store.recentContext=async(...args)=>{entered();await hold;return recent(...args);};
  let dispatched=false;const cancelledActive:boolean[]=[];
  const agent:AgentRunner={async run(){dispatched=true;return 'Execution must never start after acknowledged Stop';},async cancel(){cancelledActive.push(dispatched);}};
  const service=new AnywhereService({store,agent});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:`cancel-preparing-${mode}`,mode});
  pending=service.tick();await preparing;
  assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');assert.deepEqual(cancelledActive,[false],'runner has no active run while memory is being prepared');
  release();assert.equal(await pending,true);
  assert.equal(dispatched,false,'agent.run must not start after Stop was acknowledged');
  const stopped=await service.getRun(admin,run.id);assert.equal(stopped.state,'cancelled');assert.equal(stopped.output,'');assert.equal(stopped.error,'Cancelled by owner');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('cancellation cannot slip between a stale dispatch state read and agent registration',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_handoff_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const reading=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const thread=await store.createResource(admin,input('thread','Conversation'));
  const get=store.getRun.bind(store);let held=false;store.getRun=async(...args)=>{const value=await get(...args);if(!held){held=true;entered();await hold;}return value;};
  let dispatched=false;const service=new AnywhereService({store,agent:{async run(){dispatched=true;return 'Must not execute';},async cancel(){assert.equal(dispatched,false);}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-handoff',mode:'work'});
  pending=service.tick();const phase=await Promise.race([reading.then(()=> 'state-read'),pending.then(()=> 'finished')]);
  assert.equal(phase,'state-read','dispatch must consult durable run state');
  assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');release();await pending;
  assert.equal(dispatched,false,'a stale running snapshot cannot override acknowledged cancellation');assert.equal((await get(admin,run.id)).state,'cancelled');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('cancellation committed before claim returns still prevents dispatch',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_claim_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const claimed=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const thread=await store.createResource(admin,input('thread','Conversation'));
  const claim=store.claimRun.bind(store);store.claimRun=async()=>{const value=await claim();entered();await hold;return value;};
  let dispatched=false;const service=new AnywhereService({store,agent:{async run(){dispatched=true;return 'Must not execute';},async cancel(){assert.equal(dispatched,false);}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-claim',mode:'discuss'});
  pending=service.tick();await claimed;assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');release();await pending;
  assert.equal(dispatched,false,'a claimed running snapshot cannot restart a cancelled run');assert.equal((await service.getRun(admin,run.id)).state,'cancelled');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('cancellation finds a worker registered while its durable write was pending',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_register_${randomUUID().replaceAll('-','')}`;
 let releaseWrite!:()=>void,releaseClaim!:()=>void,releaseRead!:()=>void;
 const writeHold=new Promise<void>(resolve=>{releaseWrite=resolve;});const claimHold=new Promise<void>(resolve=>{releaseClaim=resolve;});const readHold=new Promise<void>(resolve=>{releaseRead=resolve;});
 let wrote!:()=>void,claimed!:()=>void,reading!:()=>void;
 const writing=new Promise<void>(resolve=>{wrote=resolve;});const claiming=new Promise<void>(resolve=>{claimed=resolve;});const stateRead=new Promise<void>(resolve=>{reading=resolve;});
 let pending:Promise<boolean>|undefined,cancellation:Promise<import('../src/contracts/index.js').Run>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const claim=store.claimRun.bind(store);store.claimRun=async()=>{const value=await claim();claimed();await claimHold;return value;};
  const update=store.updateRun.bind(store);store.updateRun=async(...args)=>{if(args[1]==='cancelled'){wrote();await writeHold;}return update(...args);};
  const get=store.getRun.bind(store);let holdRead=false;store.getRun=async(...args)=>{const value=await get(...args);if(holdRead){holdRead=false;reading();await readHold;}return value;};
  let dispatched=false;const service=new AnywhereService({store,agent:{async run(){dispatched=true;return 'Must not execute';},async cancel(){assert.equal(dispatched,false);}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-registration',mode:'work'});
  pending=service.tick();await claiming;cancellation=service.cancelRun(admin,run.id);await writing;
  holdRead=true;releaseClaim();await stateRead;releaseWrite();assert.equal((await cancellation).state,'cancelled');releaseRead();await pending;
  assert.equal(dispatched,false,'cancellation must find a worker registered during its durable write');assert.equal((await get(admin,run.id)).state,'cancelled');
 }finally{releaseWrite();releaseClaim();releaseRead();await cancellation;await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('a failed cancellation write leaves claimed work able to finish',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_storage_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const preparing=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const recent=store.recentContext.bind(store);store.recentContext=async(...args)=>{entered();await hold;return recent(...args);};
  const update=store.updateRun.bind(store);store.updateRun=async(...args)=>{if(args[1]==='cancelled')throw new Error('Controlled cancellation write failure');return update(...args);};
  const service=new AnywhereService({store,agent:{async run(){return 'Cancellation was not committed';}}});const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-write-failure',mode:'discuss'});
  pending=service.tick();await preparing;await assert.rejects(service.cancelRun(admin,run.id),/Controlled cancellation write failure/);release();await pending;
  const completed=await service.getRun(admin,run.id);assert.equal(completed.state,'completed','failed Stop must not strand durable state running');assert.equal(completed.output,'Cancellation was not committed');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('repeated Stop still awaits cancellation of a durable cancelled run',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_repeat_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));let active=false;
  const service=new AnywhereService({store,agent:{async run(){active=true;entered();await hold;active=false;return 'Late result';},async cancel(){release();await pending;}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-repeat',mode:'work'});pending=service.tick();await started;
  await store.updateRun(run.id,'cancelled','','Cancelled by owner');assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');assert.equal(active,false,'durable cancellation alone cannot acknowledge runner cleanup');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('running cancellation is durable before abort and releases the thread for later work',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_running_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const thread=await store.createResource(admin,input('thread','Conversation'));let first=true;let authorize:import('../src/domain/ports.js').AgentTools['authorize'];
  const service=new AnywhereService({store,agent:{async run(_run,tools){if(first){first=false;authorize=tools.authorize;entered();await hold;return 'Late result';}return 'Next run completes';},async cancel(id){assert.equal((await store.getRun(admin,id)).state,'cancelled','durable state must stop completion racing abort');release();}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-running',mode:'work'});
  pending=service.tick();await started;assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');await pending;
  assert.equal((await service.getRun(admin,run.id)).output,'');assert.ok(authorize);await assert.rejects(authorize(),{code:'run_cancelled'});
  const next=await service.createRun(admin,{threadId:thread.id,input:'Continue with new work',requestId:'after-cancel',mode:'work'});assert.equal(await service.tick(),true);assert.equal((await service.getRun(admin,next.id)).output,'Next run completes');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('cancellation during runner initialization denies its later authorization',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_initializing_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const initializing=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  let registered=false,modelDispatched=false;let denied:unknown;
  const agent:AgentRunner={async run(_run,tools){registered=true;entered();await hold;try{await tools.authorize!();}catch(error){denied=error;throw error;}modelDispatched=true;return 'Must not execute';},async cancel(){assert.equal(registered,true);}};
  const service=new AnywhereService({store,agent});const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-initializing',mode:'work'});
  pending=service.tick();await initializing;assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');release();await pending;
  assert.equal((denied as {code?:string})?.code,'run_cancelled');assert.equal(modelDispatched,false);assert.equal((await service.getRun(admin,run.id)).state,'cancelled');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

for(const mode of ['discuss','work'] as const)test(`${mode} real Pi preflight cannot send HTTP after Stop is acknowledged`,async()=>{
 const {AnywhereService}=await import('../src/application/service.js');const {PiAgentRunner}=await import('../src/infrastructure/pi/runner.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_sdk_${randomUUID().replaceAll('-','')}`;
 const root=await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));const agentDir=join(root,'agent');const sessionDir=join(root,'sessions');
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>{entered=r;});const hold=new Promise<void>(r=>{release=r;});let pending:Promise<boolean>|undefined;
 const requests:string[]=[];let authorized=0;
 const upstream=createServer(async(req,res)=>{
  if(req.url==='/preflight'){entered();await hold;res.end();return;}
  let body='';for await(const chunk of req)body+=chunk;requests.push(body);
  res.setHeader('Content-Type','text/event-stream');res.end(`data: ${JSON.stringify({id:'chat',object:'chat.completion.chunk',created:1,model:'controlled-model',choices:[{index:0,delta:{content:'Thread available'},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
 });
 await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));const address=upstream.address();assert.ok(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
 try{
  await mkdir(join(agentDir,'extensions'),{recursive:true});await writeFile(join(agentDir,'extensions','held.js'),`export default function(pi) { pi.on('before_agent_start', async () => { await fetch(${JSON.stringify(`${base}/preflight`)}); }); }`);
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const runner=new PiAgentRunner({apiUrl:`${base}/v1`,apiKey:'controlled-key',model:'controlled-model',agentDir,sessionDir});
  const agent:AgentRunner={run(run,tools){const authorize=tools.authorize;return runner.run(run,{...tools,authorize:async()=>{await authorize?.();authorized++;}});},cancel:id=>runner.cancel(id)};
  const service=new AnywhereService({store,agent});const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:`cancel-sdk-${mode}`,mode});
  pending=service.tick();await started;assert.ok(authorized>0,'the real SDK hook must hold after initial run authorization');assert.deepEqual(requests,[]);
  assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');release();await pending;
  assert.deepEqual(requests,[],'acknowledged Stop must prevent the first model HTTP request');assert.equal((await service.getRun(admin,run.id)).error,'Cancelled by owner');
  const next=await service.createRun(admin,{threadId:thread.id,input:'Continue',requestId:`after-sdk-${mode}`,mode});await service.tick();assert.equal((await service.getRun(admin,next.id)).output,'Thread available');assert.equal(requests.length,1);
  for(const dir of await readdir(sessionDir))for(const file of await readdir(join(sessionDir,dir)))assert.equal((await readFile(join(sessionDir,dir,file),'utf8')).includes('controlled-key'),false,'raw SDK sessions must not persist credentials');
 }finally{release();await pending;await new Promise<void>((r,j)=>upstream.close(e=>e?j(e):r()));await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();await rm(root,{recursive:true,force:true});}
});

for(const mode of ['discuss','work'] as const)test(`${mode} queued cancellation never claims or dispatches`,async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_queued_${randomUUID().replaceAll('-','')}`;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const service=new AnywhereService({store,agent:{async run(){assert.fail('cancelled queued run cannot dispatch');}}});const run=await service.createRun(admin,{threadId:thread.id,input:'Prepare a response',requestId:'cancel-queued',mode});
  assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');assert.equal(await service.tick(),false);assert.equal((await service.cancelRun(admin,run.id)).state,'cancelled');
 }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('revoking the submitting grant during memory preparation denies dispatch and permits later work',async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_grant_${randomUUID().replaceAll('-','')}`;let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let entered!:()=>void;const preparing=new Promise<void>(resolve=>{entered=resolve;});let pending:Promise<boolean>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const connection=await store.createResource(admin,{...input('social','Bot'),config:{platform:'telegram',credentialRef:'BOT'}});const route=await store.bindSocial(admin,{connectionId:connection.id,senderId:'sender',chatId:'chat',threadId:thread.id});
  const grant=await store.issueScopedToken(admin,{ownerId:admin.ownerId,subjectId:route.id,admin:false},hashToken('cancel-grant-token'),'Grant');const caller=(await store.authenticate(hashToken('cancel-grant-token')))!;
  const recent=store.recentContext.bind(store);store.recentContext=async(...args)=>{entered();await hold;return recent(...args);};let dispatched=false;const service=new AnywhereService({store,agent:{async run(){dispatched=true;return 'Authorized next run';}}});
  const run=await service.createRun(caller,{threadId:thread.id,input:'Prepare a response',requestId:'revoke-preparing',mode:'work'});pending=service.tick();await preparing;await store.revokeToken(admin,grant);release();await pending;
  assert.equal(dispatched,false);const failed=await service.getRun(admin,run.id);assert.equal(failed.state,'failed');assert.match(failed.error??'',/grant was revoked/);
  const next=await service.createRun(admin,{threadId:thread.id,input:'Prepare an authorized response',requestId:'after-revocation',mode:'work'});await service.tick();assert.equal((await service.getRun(admin,next.id)).output,'Authorized next run');
 }finally{release();await pending;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

for(const mode of ['attach','work'] as const)test(`${mode} running native cancellation retains its explicit refusal and active task`,async()=>{
 const {AnywhereService}=await import('../src/application/service.js');
 const pool=new Pool({connectionString:url});const schema=`cancel_native_${randomUUID().replaceAll('-','')}`;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const source=await store.createResource(admin,{...input('source','Registered native runtime'),config:{nativeTargetId:'native-pane'},capabilities:['runtime.prompt','terminal.attach']});
  const service=new AnywhereService({store,agent:{async run(){assert.fail('native runs cannot dispatch hosted Pi');},async cancel(){assert.fail('native cancellation cannot call hosted Pi');}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Use native runtime',requestId:`cancel-native-${mode}`,mode,targetId:source.id});await service.tick();
  assert.ok(await service.claimRuntime({...admin,admin:false,subjectId:source.id},source.id));
  await assert.rejects(service.cancelRun(admin,run.id),{code:'NATIVE_CANCEL_UNAVAILABLE',status:409});assert.equal((await service.getRun(admin,run.id)).state,'running');
 }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

for(const mode of ['attach','work'] as const)test(`${mode} native cancellation rechecks a held queued snapshot under the run lock`,async()=>{
 const {AnywhereService}=await import('../src/application/service.js');const pool=new Pool({connectionString:url});const schema=`cancel_native_race_${randomUUID().replaceAll('-','')}`;
 let release!:()=>void,entered!:()=>void;const hold=new Promise<void>(r=>{release=r;});const reading=new Promise<void>(r=>{entered=r;});let cancellation:Promise<unknown>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(admin,input('thread','Conversation'));
  const source=await store.createResource(admin,{...input('source','Registered native runtime'),config:{nativeTargetId:'native-pane'},capabilities:['runtime.prompt','terminal.attach']});const caller={...admin,admin:false,subjectId:source.id};
  const service=new AnywhereService({store,agent:{async run(){assert.fail('native work cannot reach hosted Pi');},async cancel(){assert.fail('running native cancellation must refuse');}}});
  const run=await service.createRun(admin,{threadId:thread.id,input:'Use native runtime',requestId:`native-race-${mode}`,mode,targetId:source.id});
  const get=store.getRun.bind(store);let held=false;store.getRun=async(...args)=>{const value=await get(...args);if(!held){held=true;assert.equal(value.state,'queued');entered();await hold;}return value;};
  cancellation=service.cancelRun(admin,run.id).then(value=>({value,error:undefined}),error=>({value:undefined,error}));await reading;
  await service.tick();const task=await service.claimRuntime(caller,source.id);assert.ok(task);release();
  const outcome=await cancellation as {error?:unknown};assert.ok(outcome.error instanceof Error);assert.equal((outcome.error as {code?:string}).code,'NATIVE_CANCEL_UNAVAILABLE');assert.equal((outcome.error as {status?:number}).status,409);assert.equal(outcome.error.message,'Native execution has no acknowledged cancellation protocol; inspect the target before continuing');
  assert.equal((await get(admin,run.id)).state,'running');assert.equal((await pool.query(`SELECT state FROM "${schema}".runtime_tasks WHERE id=$1`,[task.id])).rows[0].state,'claimed');
  assert.equal((await store.completeRuntime(caller,source.id,task.id,{state:'completed',output:'Native finished'})).output,'Native finished');assert.equal((await service.cancelRun(admin,run.id)).state,'completed');
  const queued=await service.createRun(admin,{threadId:thread.id,input:'Queued native task',requestId:`native-queued-${mode}`,mode,targetId:source.id});store.getRun=get;
  const queuedService=new AnywhereService({store});assert.equal((await queuedService.cancelRun(admin,queued.id)).state,'cancelled');assert.equal(await queuedService.tick(),false);
  const uncertain=await service.createRun(admin,{threadId:thread.id,input:'Uncertain native task',requestId:`native-unknown-${mode}`,mode,targetId:source.id});await store.claimRun();await store.recoverRuns();assert.equal((await service.cancelRun(admin,uncertain.id)).state,'unknown');
 }finally{release();await cancellation;await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('indexing isolates a failed document and serializes concurrent maintenance callers',async()=>{
  const {AnywhereService}=await import('../src/application/service.js');
  const pool=new Pool({connectionString:url});const schema=`index_service_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    const binding=await ingest(store,'index');
    await store.projectExchange({binding,exchange:{archiveId:'index-1',agent:'pi',sessionId:binding.gatewaySessionId,occurredAt:new Date().toISOString(),input:[],output:[],cut:false,metadata:{}},parts:[{role:'user',text:'invalid',ordinal:0},{role:'user',text:'valid evidence',ordinal:1}]});
    let calls=0;let release!:()=>void;let started!:()=>void;const entered=new Promise<void>(r=>{started=r;});const hold=new Promise<void>(r=>{release=r;});
    const service=new AnywhereService({store,embeddings:{model:'configured',async embed(texts){calls++;if(texts[0]==='invalid')throw new Error('controlled bad evidence');started();await hold;return [[1,0]];}}});
    const first=service.indexPending();await entered;const second=service.indexPending();release();
    await Promise.all([first,second]);assert.equal(calls,2,'concurrent caller must share one indexing loop');
    const pending=await store.pendingEmbeddings(20);assert.equal(pending.length,0,'failed oldest evidence is deferred and valid evidence saved');
    const items=(await store.listContext(admin,0,10)).items;const jobs=(await pool.query(`SELECT context_id,error_code FROM "${schema}".embedding_jobs`)).rows;
    assert.equal(jobs.length,1);assert.equal(jobs[0].context_id,items[0]?.id);assert.equal(jobs[0].error_code,'EMBEDDING_FAILED');
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('missing agent is explicit failure and never fabricates an answer',async()=>{
  const {AnywhereService}=await import('../src/application/service.js');
  const pool=new Pool({connectionString:url});const schema=`service_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    
    const thread=await store.createResource(admin,input('thread','Ideas'));
    const service=new AnywhereService({store});
    const run=await service.createRun(admin,{threadId:thread.id,input:'hello',requestId:'missing-agent',mode:'discuss'});
    await service.tick();const result=await service.getRun(admin,run.id);
    assert.equal(result.state,'failed');assert.equal(result.output,'');assert.match(result.error??'',/not configured/i);
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
