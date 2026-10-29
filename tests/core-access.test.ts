import test from 'node:test';import assert from 'node:assert/strict';import{randomUUID}from'node:crypto';import{Pool}from'pg';
import{PostgresStore,migrate}from'../src/infrastructure/postgres/store.js';import type{Principal,ResourceInput}from'../src/contracts/index.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'test DB required');
const p:Principal={ownerId:'o',subjectId:'admin',admin:true};const input=(kind:ResourceInput['kind'],name:string):ResourceInput=>({kind,name,enabled:true,config:{},capabilities:[]});
test('queued work in a disabled thread is not claimed for execution',async()=>{
const pool=new Pool({connectionString:url});const schema=`access_${randomUUID().replaceAll('-','')}`;try{await migrate(pool,{schema});const s=new PostgresStore(pool,{schema});const t=await s.createResource(p,input('thread','Thread'));await s.createRun(p,{threadId:t.id,requestId:'blocked',input:'do something',mode:'discuss'});await s.updateResource(p,t.id,{enabled:false},t.revision);assert.equal(await s.claimRun(),null);}finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}});
