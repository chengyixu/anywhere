import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {serve} from '@hono/node-server';
import {PostgresStore,migrate,hashToken} from '../src/infrastructure/postgres/store.js';
import {AnywhereService} from '../src/application/service.js';
import {PiAgentRunner} from '../src/infrastructure/pi/runner.js';
import {MagpieArchiveReader} from '../src/infrastructure/magpie/archive.js';
import {createApp} from '../src/interfaces/app.js';
import {AnywhereClient} from '../src/client/index.js';
import type {Principal} from '../src/contracts/index.js';

const databaseUrl=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(databaseUrl,'isolated test DB required');

test('hosted Pi sends its persistent native Magpie identity without creating a project binding',async()=>{
 const schema=`product_${randomUUID().replaceAll('-','')}`;const pool=new Pool({connectionString:databaseUrl});
 const state=await mkdtemp(join(tmpdir(),'anywhere-product-'));let receivedSession='';let phoneInput='';
 const upstream=createServer(async(req,res)=>{
  if(req.url==='/api/sessions?limit=5000'){
   res.setHeader('content-type','application/json');res.end(JSON.stringify({sessions:[{agent:'pi',id:receivedSession,gateway:true}]}));return;
  }
  if(req.url?.startsWith('/api/sessions/manage?agent=')){
   const agent=new URL(req.url,'http://localhost').searchParams.get('agent');
   res.setHeader('content-type','application/json');res.end(JSON.stringify({agent,recording:true,sessions:[{agent,id:receivedSession,gateway:true,size:1024}]}));return;
  }
  if(req.url?.startsWith('/api/sessions/transcript')){
   assert.match(req.headers.cookie??'',/^magpie_web_\d+=archive-test-key$/);
   assert.equal(new URL(req.url,'http://localhost').searchParams.get('id'),receivedSession);
   res.setHeader('content-type','application/json');res.end(JSON.stringify({source:'gateway',captured:1,cut:false,parts:[{role:'user',text:phoneInput},{role:'assistant',text:'Preserve the risk budget at the project boundary.'}]}));return;
  }
  assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer inference-test-key');
  receivedSession=String(req.headers['x-magpie-session']);assert.match(receivedSession,/^[0-9a-f-]{36}$/);
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);const content=body.messages.findLast((m:{role:string})=>m.role==='user').content;phoneInput=typeof content==='string'?content:content.filter((p:{type:string})=>p.type==='text').map((p:{text:string})=>p.text).join('\n');
  assert.equal(phoneInput,'Phone idea: keep a portfolio risk budget');
  res.setHeader('content-type','text/event-stream');
  res.write(`data: ${JSON.stringify({id:'reply',object:'chat.completion.chunk',created:1,model:'test-model',choices:[{index:0,delta:{content:'Preserve the risk budget at the project boundary.'},finish_reason:null}]})}\n\n`);
  res.write(`data: ${JSON.stringify({id:'reply',object:'chat.completion.chunk',created:1,model:'test-model',choices:[{index:0,delta:{},finish_reason:'stop'}]})}\n\n`);res.end('data: [DONE]\n\n');
 });
 await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));const upstreamAddress=upstream.address();assert.ok(upstreamAddress&&typeof upstreamAddress!=='string');
 let server:ReturnType<typeof serve>|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const admin:Principal={ownerId:'owner',subjectId:'admin',admin:true,projectIds:[]};const adminToken='test-bootstrap-token-not-used-outside-this-test';
  await store.bootstrapToken(admin,hashToken(adminToken),'test');
  const base=`http://127.0.0.1:${upstreamAddress.port}`;
  const service=new AnywhereService({store,archive:new MagpieArchiveReader({adminUrl:base,adminKey:'archive-test-key'}),history:{async list(){return{sessions:[],limit:5000 as const,possiblyTruncated:false};}},magpieContext:{async search(){return{hits:[],searched:1,total:1,cut:false,unread:false,notice:'Lexical only.'};},async read(_owner,input){return{agent:input.agent,sessionId:input.sessionId,parts:[],cut:false,notice:'Exact identity.'};}},magpieOwnerId:'owner',agent:new PiAgentRunner({apiUrl:`${base}/v1`,apiKey:'inference-test-key',model:'test-model',sessionDir:state})});
  const app=createApp({store,service});server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0});await new Promise<void>(r=>server!.once('listening',r));const address=server.address();assert.ok(address&&typeof address!=='string');
  const url=`http://127.0.0.1:${address.port}`;const setup=new AnywhereClient({baseUrl:url,token:adminToken});
  const project=await setup.createResource({kind:'project',name:'Project X'});const thread=await setup.createResource({kind:'thread',parentId:project.id,name:'Phone ideas'});
  const phoneToken=await setup.createToken({subjectId:'phone',projectIds:[project.id],label:'phone'});const desktopToken=await setup.createToken({subjectId:'desktop',projectIds:[project.id],label:'desktop'});
  const phone=new AnywhereClient({baseUrl:url,token:phoneToken.token});const desktop=new AnywhereClient({baseUrl:url,token:desktopToken.token});
  const run=await phone.submitRun({projectId:project.id,threadId:thread.id,requestId:'phone-request',input:'Phone idea: keep a portfolio risk budget'});
  assert.equal(run.state,'queued');await service.tick();assert.equal((await desktop.getRun(run.id)).state,'completed');
  assert.match(receivedSession,/^[0-9a-f-]{36}$/);
  assert.equal((await setup.listBindings()).length,0,'hosted Pi does not allocate an Anywhere project binding for Magpie native sessions');
  const history=await new (await import('../src/infrastructure/magpie/history.js')).MagpieHistoryReader({adminUrl:base,adminKey:'archive-test-key',contextOwnerId:'owner'}).list();
  assert.ok(history.sessions.some(session=>session.agent==='pi'&&session.id===receivedSession));
 }catch(error){console.error(error);throw error;}finally{
  if(server){if('closeAllConnections' in server)server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));}
  upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();await rm(state,{recursive:true,force:true});
 }
});
