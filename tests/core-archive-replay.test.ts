import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PostgresStore,migrate } from '../src/infrastructure/postgres/store.js';
import type { Principal } from '../src/contracts/index.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;assert.ok(url,'ANYWHERE_TEST_DATABASE_URL is required');

test('rereading unchanged bounded gateway evidence does not conflict on observation time',async()=>{
  const pool=new Pool({connectionString:url});const schema=`replay_${randomUUID().replaceAll('-','')}`;
  const p:Principal={ownerId:'o',subjectId:'admin',admin:true,projectIds:[]};
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    const project=await store.createResource(p,{kind:'project',name:'p',enabled:true,config:{},capabilities:[]});
    const thread=await store.createResource(p,{kind:'thread',parentId:project.id,name:'t',enabled:true,config:{},capabilities:[]});
    const source=await store.createResource(p,{kind:'source',name:'s',enabled:true,config:{},capabilities:[]});
    const binding=await store.createBinding(p,{sourceId:source.id,projectId:project.id,threadId:thread.id,agent:'pi',nativeSessionId:'native'});
    const make=(time:string,captured:number)=>({binding,exchange:{archiveId:'prefix-hash',agent:'pi',sessionId:binding.gatewaySessionId,occurredAt:time,input:[],output:[],cut:false,metadata:{timestampKind:'observed',timestampSource:'reader_observation',observedAt:time,occurrenceTime:'unknown',captured,ordinal:0}},parts:[{role:'user' as const,text:'a retained idea',ordinal:0}]});
    assert.equal(await store.projectExchange(make('2026-10-14T00:00:00.000Z',1)),1);
    assert.equal(await store.projectExchange(make('2026-10-14T00:01:00.000Z',2)),0);
    assert.equal((await store.listContext(p,project.id,0,10)).items.length,1);
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
