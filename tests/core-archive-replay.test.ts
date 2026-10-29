import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PostgresStore,migrate } from '../src/infrastructure/postgres/store.js';
import type { ArchivePart, Principal } from '../src/contracts/index.js';
import { AnywhereService } from '../src/application/service.js';
import { normalizeMagpieTranscript } from '../src/infrastructure/magpie/archive.js';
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

test('rolling snapshot replay imports only new evidence and retains legacy and earlier stored records',async()=>{
  const pool=new Pool({connectionString:url});const schema=`replay_${randomUUID().replaceAll('-','')}`;
  const p:Principal={ownerId:'o',subjectId:'admin',admin:true,projectIds:[]};
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    const project=await store.createResource(p,{kind:'project',name:'p',enabled:true,config:{},capabilities:[]});
    const thread=await store.createResource(p,{kind:'thread',parentId:project.id,name:'t',enabled:true,config:{},capabilities:[]});
    const source=await store.createResource(p,{kind:'source',name:'s',enabled:true,config:{},capabilities:[]});
    const binding=await store.createBinding(p,{sourceId:source.id,projectId:project.id,threadId:thread.id,agent:'pi',nativeSessionId:'native'});
    const prefix:ArchivePart={role:'user',text:'earlier note'};
    const repeat:ArchivePart={role:'tool',kind:'tool_result',name:'search',text:'retained result',cut:0};
    const tail:ArchivePart={role:'assistant',text:'retained answer'};
    const initial=[prefix,repeat,tail,repeat];
    // Existing prefix-derived rows are immutable evidence, including old duplicates.
    for(const archiveId of ['magpie-snapshot:legacy-prefix-a','magpie-snapshot:legacy-prefix-b']){
      await store.projectExchange({binding,exchange:{archiveId,agent:binding.agent,sessionId:binding.gatewaySessionId,occurredAt:'2026-10-14T00:00:00.000Z',input:[repeat],output:[],cut:false,metadata:{source:'gateway',timestampKind:'observed',observedAt:'2026-10-14T00:00:00.000Z',occurrenceTime:'unknown',identityKind:'derived_snapshot_prefix',ordinal:1}},parts:[{...repeat,ordinal:0}]});
    }
    const legacy=(await store.listContext(p,project.id,0,100)).items;
    assert.equal(legacy.length,2);
    let payload={source:'gateway',cut:false,captured:1,parts:initial};
    const service=new AnywhereService({store,archive:{read:async scope=>normalizeMagpieTranscript(payload,scope)}});
    const sync=async(imported:number)=>assert.deepEqual(await service.syncArchive(p),{imported,bindings:1,errors:[]});
    await sync(4);
    const first=(await store.listContext(p,project.id,0,100)).items;
    assert.deepEqual(first.slice(0,2),legacy);
    assert.equal(new Set(first.slice(2).map(item=>item.archiveId)).size,4);
    const changed={...prefix,text:'edited earlier note'};
    payload={...payload,captured:2,parts:[changed,...initial.slice(1)]};
    await sync(1);
    assert.deepEqual((await store.listContext(p,project.id,0,100)).items.slice(0,first.length),first);
    const changedRows=(await store.listContext(p,project.id,0,100)).items;
    assert.deepEqual(changedRows.map(item=>item.text),['retained result','retained result','earlier note','retained result','retained answer','retained result','edited earlier note']);
    payload={...payload,captured:3,cut:true,parts:initial.slice(1)};
    await sync(0);
    assert.deepEqual((await store.listContext(p,project.id,0,100)).items,changedRows);
    const appended:ArchivePart={role:'user',text:'new note'};
    payload={...payload,captured:4,parts:[...payload.parts,appended,repeat]};
    await sync(2);
    const appendedRows=(await store.listContext(p,project.id,0,100)).items;
    assert.deepEqual(appendedRows.slice(0,changedRows.length),changedRows);
    assert.deepEqual(appendedRows.slice(-2).map(item=>item.text),['new note','retained result']);
    payload={...payload,captured:5};await sync(0);
    // Removing the first identical repeat shifts occurrence slots; native event identity is unknowable.
    payload={...payload,captured:6,parts:[tail,repeat,appended,repeat]};await sync(0);
    assert.deepEqual((await store.listContext(p,project.id,0,100)).items,appendedRows);
    for(const change of [{cut:1},{kind:'text'},{name:'fetch'},{role:'assistant' as const},{text:'changed result'}]){
      payload={...payload,captured:payload.captured+1,parts:[{...repeat,...change},tail,repeat,appended,repeat]};
      const before=(await store.listContext(p,project.id,0,100)).items;
      await sync(1);
      const after=(await store.listContext(p,project.id,0,100)).items;
      assert.deepEqual(after.slice(0,before.length),before);
      assert.equal(after.at(-1)?.text,change.text??repeat.text);
      assert.equal(after.at(-1)?.role,change.role??repeat.role);
    }
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
