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

test('phone chat through actual Pi becomes scoped central evidence recalled by a separate local client',async()=>{
 const schema=`product_${randomUUID().replaceAll('-','')}`;const pool=new Pool({connectionString:databaseUrl});
 const state=await mkdtemp(join(tmpdir(),'anywhere-product-'));let receivedSession='';let phoneInput='';
 const upstream=createServer(async(req,res)=>{
  if(req.url?.startsWith('/api/sessions/transcript')){
   assert.match(req.headers.cookie??'',/^magpie_web_\d+=archive-test-key$/);
   assert.equal(new URL(req.url,'http://localhost').searchParams.get('id'),receivedSession);
   res.setHeader('content-type','application/json');res.end(JSON.stringify({source:'gateway',captured:1,cut:false,parts:[{role:'user',text:phoneInput},{role:'assistant',text:'Preserve the risk budget at the project boundary.'}]}));return;
  }
  assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer inference-test-key');
  receivedSession=String(req.headers['x-magpie-session']);assert.match(receivedSession,/^aw_/);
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
  const service=new AnywhereService({store,archive:new MagpieArchiveReader({adminUrl:base,adminKey:'archive-test-key'}),agent:new PiAgentRunner({apiUrl:`${base}/v1`,apiKey:'inference-test-key',model:'test-model',sourceId:'hosted',sessionDir:state})});
  const app=createApp({store,service});server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0});await new Promise<void>(r=>server!.once('listening',r));const address=server.address();assert.ok(address&&typeof address!=='string');
  const url=`http://127.0.0.1:${address.port}`;const setup=new AnywhereClient({baseUrl:url,token:adminToken});
  const project=await setup.createResource({kind:'project',name:'Project X'});const thread=await setup.createResource({kind:'thread',parentId:project.id,name:'Phone ideas'});
  const phoneToken=await setup.createToken({subjectId:'phone',projectIds:[project.id],label:'phone'});const desktopToken=await setup.createToken({subjectId:'desktop',projectIds:[project.id],label:'desktop'});
  const phone=new AnywhereClient({baseUrl:url,token:phoneToken.token});const desktop=new AnywhereClient({baseUrl:url,token:desktopToken.token});
  const run=await phone.submitRun({projectId:project.id,threadId:thread.id,requestId:'phone-request',input:'Phone idea: keep a portfolio risk budget'});
  assert.equal(run.state,'queued');await service.tick();assert.equal((await desktop.getRun(run.id)).state,'completed');
  const sync=await setup.syncArchive();assert.equal(sync.imported,2);assert.equal((await setup.syncArchive()).imported,0);
  const recalled=await desktop.search({query:'portfolio risk budget',projectId:project.id,mode:'lexical'});assert.equal(recalled.hits[0]?.item.role,'user');assert.equal(recalled.hits[0]?.item.text,phoneInput);
  const catchup=await desktop.catchup(project.id,'herdr-session');assert.equal(catchup.items.length,2);assert.equal((await desktop.catchup(project.id,'herdr-session')).items.length,2);
  await desktop.ack({projectId:project.id,consumer:'herdr-session',through:catchup.cursor});assert.equal((await desktop.catchup(project.id,'herdr-session')).items.length,0);
  assert.equal((await phone.catchup(project.id,'phone-session')).items.length,2);
  const otherProject=await setup.createResource({kind:'project',name:'Private'});await assert.rejects(desktop.search({query:'risk',projectId:otherProject.id,mode:'lexical'}),e=>e instanceof Error&&'status'in e&&e.status===403);
 }catch(error){console.error(error);throw error;}finally{
  if(server){if('closeAllConnections' in server)server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));}
  upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();await rm(state,{recursive:true,force:true});
 }
});
