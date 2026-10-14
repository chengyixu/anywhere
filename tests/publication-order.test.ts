import test from 'node:test';import assert from 'node:assert/strict';import{randomUUID}from'node:crypto';import{Pool,type PoolClient}from'pg';import{PostgresStore,migrate}from'../src/infrastructure/postgres/store.js';import type{Principal,ResourceInput,SessionBinding}from'../src/contracts/index.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'test database required');
const p:Principal={ownerId:'o',subjectId:'admin',admin:true,projectIds:[]};const input=(kind:ResourceInput['kind'],name:string,parentId?:string):ResourceInput=>({kind,name,...(parentId?{parentId}:{}),enabled:true,config:{},capabilities:[]});

test('a later project publication cannot commit ahead of a held earlier publication',async()=>{
 const pool=new Pool({connectionString:url});const schema=`publication_${randomUUID().replaceAll('-','')}`;let lock:PoolClient|undefined;
 try{await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const project=await store.createResource(p,input('project','P'));const thread=await store.createResource(p,input('thread','T',project.id));const source=await store.createResource(p,input('source','S'));const binding=await store.createBinding(p,{sourceId:source.id,projectId:project.id,threadId:thread.id,agent:'pi',nativeSessionId:'one'});
 lock=await pool.connect();await lock.query('BEGIN');await lock.query(`SET LOCAL search_path TO "${schema}",public`);await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`context-publication:o:${project.id}`]);
 const evidence=(b:SessionBinding,text:string)=>({binding:b,exchange:{archiveId:text,agent:'pi',sessionId:b.gatewaySessionId,occurredAt:'2026-10-14T00:00:00.000Z',input:[],output:[],cut:false,metadata:{}},parts:[{role:'user' as const,text,ordinal:0}]});
 let settled=false;const pending=store.projectExchange(evidence(binding,'late')).then(v=>{settled=true;return v;});
 await new Promise(r=>setTimeout(r,25));assert.equal(settled,false,'Publication must wait for the earlier project transaction to commit');await lock.query('COMMIT');lock.release();lock=undefined;assert.equal(await pending,1);
 }finally{if(lock){await lock.query('ROLLBACK');lock.release();}await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
