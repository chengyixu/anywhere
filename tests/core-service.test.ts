import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate, PostgresStore } from '../src/infrastructure/postgres/store.js';
import type { Principal, ResourceInput } from '../src/contracts/index.js';
import type { AgentRunner } from '../src/domain/ports.js';

const url=process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(url,'ANYWHERE_TEST_DATABASE_URL is required');
const admin:Principal={ownerId:'service-owner',subjectId:'service-admin',admin:true,projectIds:[]};
const input=(kind:ResourceInput['kind'],name:string,parentId?:string):ResourceInput=>({kind,name,...(parentId?{parentId}:{}),enabled:true,config:{},capabilities:[]});

test('hosted worker persists answer, binds central gateway session and scopes recall tools',async()=>{
  const {AnywhereService}=await import('../src/application/service.js');
  const pool=new Pool({connectionString:url});const schema=`service_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    const project=await store.createResource(admin,input('project','Project'));
    const thread=await store.createResource(admin,input('thread','Ideas',project.id));
    const agent:AgentRunner={async run(run,tools){assert.equal(run.input,'phone thought');assert.ok(tools.gatewaySessionId);assert.deepEqual(await tools.search('unrelated',project.id),[]);await assert.rejects(tools.search('other','not-authorized'));return 'The shared idea is preserved.';}};
    const service=new AnywhereService({store,agent});
    const run=await service.createRun(admin,{projectId:project.id,threadId:thread.id,input:'phone thought',requestId:'request-1',mode:'discuss'});
    assert.equal(run.state,'queued');assert.equal(await service.tick(),true);
    assert.equal((await service.getRun(admin,run.id)).output,'The shared idea is preserved.');
    const bindings=await store.listBindings(admin);assert.equal(bindings.length,1);assert.equal(bindings[0]?.threadId,thread.id);
    const search=await service.search(admin,{query:'idea',projectId:project.id,limit:12,mode:'hybrid'});
    assert.equal(search.semantic,'unavailable');assert.ok(search.notice);
    assert.equal((await service.health()).agent,'ready');
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('missing agent is explicit failure and never fabricates an answer',async()=>{
  const {AnywhereService}=await import('../src/application/service.js');
  const pool=new Pool({connectionString:url});const schema=`service_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});
    const project=await store.createResource(admin,input('project','Project'));
    const thread=await store.createResource(admin,input('thread','Ideas',project.id));
    const service=new AnywhereService({store});
    const run=await service.createRun(admin,{projectId:project.id,threadId:thread.id,input:'hello',requestId:'missing-agent',mode:'discuss'});
    await service.tick();const result=await service.getRun(admin,run.id);
    assert.equal(result.state,'failed');assert.equal(result.output,'');assert.match(result.error??'',/not configured/i);
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
