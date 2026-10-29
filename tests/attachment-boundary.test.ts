import test from 'node:test';import assert from 'node:assert/strict';import{randomUUID}from'node:crypto';import{Pool}from'pg';import{mkdtemp,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join}from'node:path';import{PostgresStore,migrate}from'../src/infrastructure/postgres/store.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'test DB required');
test('private attachments validate thread ownership, retain original bytes and reject unsafe content',async()=>{
 const{AttachmentStore}=await import('../src/infrastructure/attachments/index.js');const pool=new Pool({connectionString:url});const schema=`files_${randomUUID().replaceAll('-','')}`;const root=await mkdtemp(join(tmpdir(),'anywhere-files-'));const p={ownerId:'o',subjectId:'admin',admin:true};
 try{await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const thread=await store.createResource(p,{kind:'thread',name:'T',enabled:true,config:{},capabilities:[]});const files=new AttachmentStore({pool,store,schema,root,maxBytes:1024});
 const file=await files.create(p,{threadId:thread.id,name:'idea.txt',mimeType:'text/plain'},Buffer.from('手机上的想法: keep the risk budget'));
 assert.equal(file.name,'idea.txt');assert.equal(file.text,'手机上的想法: keep the risk budget');assert.deepEqual((await files.read(p,file.id)).bytes,Buffer.from(file.text));assert.equal('path'in file,false);
 await assert.rejects(files.read({...p,ownerId:'other'},file.id));await assert.rejects(files.create(p,{threadId:thread.id,name:'../../private',mimeType:'text/plain'},Buffer.from('bad')));await assert.rejects(files.create(p,{threadId:thread.id,name:'huge.txt',mimeType:'text/plain'},Buffer.alloc(2048)));await assert.rejects(files.create(p,{threadId:thread.id,name:'fake.png',mimeType:'image/png'},Buffer.from('not a PNG')));
 }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();await rm(root,{recursive:true,force:true});}
});
