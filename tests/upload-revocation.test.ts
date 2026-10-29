import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pool} from 'pg';
import {PostgresStore,migrate,hashToken} from '../src/infrastructure/postgres/store.js';
import {AttachmentStore} from '../src/infrastructure/attachments/index.js';
import {AnywhereService} from '../src/application/service.js';
import {createApp} from '../src/interfaces/app.js';
import type {Principal} from '../src/contracts/index.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'isolated local database required');

test('real upload boundary refuses a token revoked during extraction before metadata admission',async()=>{
 const pool=new Pool({connectionString:url}),schema=`upload_revoke_${randomUUID().replaceAll('-','')}`,root=await mkdtemp(join(tmpdir(),'anywhere-upload-revoke-'));
 const admin:Principal={ownerId:'upload-owner',subjectId:'admin',admin:true};let release!:()=>void;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
  const thread=await store.createResource(admin,{kind:'thread',name:'Files',config:{},enabled:true,capabilities:[]});
  const connection=await store.createResource(admin,{kind:'social',name:'Bot',config:{platform:'telegram',credentialRef:'BOT'},enabled:true,capabilities:[]});
  const route=await store.bindSocial(admin,{connectionId:connection.id,senderId:'uploader',chatId:'chat',threadId:thread.id});
  const key='controlled-upload-token-only';const tokenId=await store.issueScopedToken(admin,{ownerId:admin.ownerId,admin:false,subjectId:route.id},hashToken(key),'Uploader');
  let notify!:()=>void;const entered=new Promise<void>(r=>{notify=r;}),held=new Promise<void>(r=>{release=r;});
  const files=new AttachmentStore({pool,store,schema,root,extractor:{async extract(){notify();await held;return {text:'private extracted text',extractionInfo:{method:'pdf',truncated:false}};}}});
  const service=new AnywhereService({store,attachments:files});const app=createApp({store,service,attachments:files});
  const form=new FormData();form.set('threadId',thread.id);form.set('file',new Blob(['%PDF-1.4\ncontrolled'],{type:'application/pdf'}),'note.pdf');
  const pending=app.request('/api/attachments',{method:'POST',headers:{authorization:`Bearer ${key}`},body:form});
  await entered;await store.revokeToken(admin,tokenId);release();
  const response=await pending;assert.equal(response.status,401);assert.equal((await response.json() as {error:{code:string}}).error.code,'UNAUTHORIZED');
  assert.equal((await pool.query(`SELECT count(*) FROM "${schema}".attachments`)).rows[0].count,'0');assert.deepEqual(await readdir(root),[]);
 }finally{release?.();await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();await rm(root,{recursive:true,force:true});}
});
