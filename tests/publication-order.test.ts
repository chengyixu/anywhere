import test from 'node:test';import assert from 'node:assert/strict';import{randomUUID}from'node:crypto';import{Pool,type PoolClient}from'pg';import{PostgresStore,migrate}from'../src/infrastructure/postgres/store.js';import type{Principal,SessionBinding}from'../src/contracts/index.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'test database required');
const p:Principal={ownerId:'o',subjectId:'admin',admin:true};

test('a later owner publication cannot commit ahead of a held earlier publication',async()=>{
 const pool=new Pool({connectionString:url});const schema=`publication_${randomUUID().replaceAll('-','')}`;let lock:PoolClient|undefined;
 try{await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const binding=(await store.ingestSessions(p,[{agent:'pi',id:'one',signature:'v1'}]))[0]!.binding;
 lock=await pool.connect();await lock.query('BEGIN');await lock.query(`SET LOCAL search_path TO "${schema}",public`);await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['context-publication:o']);
 const evidence=(b:SessionBinding,text:string)=>({binding:b,exchange:{archiveId:text,agent:'pi',sessionId:b.gatewaySessionId,occurredAt:'2026-10-14T00:00:00.000Z',input:[],output:[],cut:false,metadata:{}},parts:[{role:'user' as const,text,ordinal:0}]});
 let settled=false;const pending=store.projectExchange(evidence(binding,'late')).then(v=>{settled=true;return v;});
 await new Promise(r=>setTimeout(r,25));assert.equal(settled,false,'Publication must wait for the earlier owner transaction to commit');await lock.query('COMMIT');lock.release();lock=undefined;assert.equal(await pending,1);
 }finally{if(lock){await lock.query('ROLLBACK');lock.release();}await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('publications to different threads of one owner are serialized through a single lock',async()=>{
 const pool=new Pool({connectionString:url});const schema=`publication_${randomUUID().replaceAll('-','')}`;let lock:PoolClient|undefined;
 try{await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const bound=await store.ingestSessions(p,[{agent:'pi',id:'one',signature:'v1'},{agent:'pi',id:'two',signature:'v1'}]);assert.equal(bound.length,2);assert.notEqual(bound[0]!.binding.threadId,bound[1]!.binding.threadId);
 lock=await pool.connect();await lock.query('BEGIN');await lock.query(`SET LOCAL search_path TO "${schema}",public`);await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['context-publication:o']);
 const evidence=(b:SessionBinding,text:string)=>({binding:b,exchange:{archiveId:text,agent:'pi',sessionId:b.gatewaySessionId,occurredAt:'2026-10-14T00:00:00.000Z',input:[],output:[],cut:false,metadata:{}},parts:[{role:'user' as const,text,ordinal:0}]});
 const settled:string[]=[];const pending=bound.map(({binding},index)=>store.projectExchange(evidence(binding,`thread-${index}`)).then(v=>{settled.push(binding.threadId);return v;}));
 await new Promise(r=>setTimeout(r,25));assert.deepEqual(settled,[],'No thread of the owner may publish past the held publication');await lock.query('COMMIT');lock.release();lock=undefined;assert.deepEqual(await Promise.all(pending),[1,1]);
 const sequences=(await store.listContext(p,0,10)).items.map(item=>item.sequence);assert.deepEqual(sequences,[...sequences].sort((a,b)=>a-b));assert.equal(new Set(sequences).size,2);
 }finally{if(lock){await lock.query('ROLLBACK');lock.release();}await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
