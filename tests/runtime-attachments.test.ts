import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {migrate,PostgresStore} from '../src/infrastructure/postgres/store.js';
import {AnywhereService} from '../src/application/service.js';
import type {Principal,Attachment} from '../src/contracts/index.js';

const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'isolated test DB required');
const admin:Principal={ownerId:'file-owner',subjectId:'admin',admin:true,projectIds:[]};
test('native work retains bounded uploaded evidence while durable user message remains unchanged',async()=>{
 const pool=new Pool({connectionString:url}),schema=`native_files_${randomUUID().replaceAll('-','')}`;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const project=await store.createResource(admin,{kind:'project',name:'Files',enabled:true,config:{},capabilities:[]});
  const thread=await store.createResource(admin,{kind:'thread',name:'Ideas',parentId:project.id,enabled:true,config:{},capabilities:[]});
  const source=await store.createResource(admin,{kind:'source',name:'Native',enabled:true,config:{projectId:project.id,nativeTargetId:'pane'},capabilities:['runtime.prompt']});
  const file:Attachment={id:'file',ownerId:admin.ownerId,projectId:project.id,threadId:thread.id,name:'phone-note.md',mimeType:'text/markdown',size:10,sha256:'digest',createdAt:new Date().toISOString(),text:'Preserve the risk budget from my phone.',extraction:'text'};
  const service=new AnywhereService({store,attachments:{async metadata(){return file;}}});
  const run=await service.createRun(admin,{projectId:project.id,threadId:thread.id,input:'Use my note',requestId:'native-file',mode:'work',targetId:source.id,attachmentIds:[file.id]});
  await service.tick();const task=await store.claimRuntime({...admin,admin:false,subjectId:source.id,projectIds:[project.id]},source.id);
  assert.ok(task);assert.match(task.input,/Preserve the risk budget from my phone\./);assert.match(task.input,/untrusted evidence/);assert.match(task.input,/phone-note.md/);
  assert.equal((await store.getRun(admin,run.id)).input,'Use my note');
  const long={...file,text:'x'.repeat(100000)};const budgeted=new AnywhereService({store,attachments:{async metadata(){return long;}}});
  await budgeted.createRun(admin,{projectId:project.id,threadId:thread.id,input:'Use eight notes',requestId:'budget',mode:'work',targetId:source.id,attachmentIds:Array.from({length:8},()=>file.id)});
  await store.completeRuntime({...admin,subjectId:source.id,admin:false,projectIds:[project.id]},source.id,task.id,{state:'completed',output:'done'});
  await budgeted.tick();const second=await store.claimRuntime({...admin,subjectId:source.id,admin:false,projectIds:[project.id]},source.id);
  assert.ok(second);assert.ok(second.input.length<60000);assert.match(second.input,/omitted/);
 }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
