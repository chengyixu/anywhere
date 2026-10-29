import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AnywhereApiError} from '../client/index.js';
import type {Principal,Resource,SessionBinding} from '../contracts/index.js';
import type {ConnectorConfig} from '../contracts/connector.js';

const stamp='2026-10-19T00:00:00.000Z';
const principal:Principal={ownerId:'owner',subjectId:'source',admin:false,projectIds:['project']};
const config:ConnectorConfig={sourceId:'source',binary:'/usr/bin/true',targets:[{id:'old-terminal',agentId:'w1:p1'}],env:{HERDR_SOCKET_PATH:'/controlled/socket'}};
const workspace:Resource={id:'workspace',ownerId:'owner',kind:'workspace',parentId:'project',name:'Registered',enabled:true,config:{sourceId:'source',nativeWorkspaceId:'w1'},capabilities:[],revision:1,createdAt:stamp,updatedAt:stamp};
const agent=(id='session-1',workspaceId='w1')=>({workspace_id:workspaceId,agent_session:{source:'herdr:claude',agent:'claude',kind:'id',value:id}});
const binding=(id='session-1'):SessionBinding=>({id:'binding',ownerId:'owner',sourceId:'source',projectId:'project',threadId:'thread',agent:'claude',nativeSessionId:id,gatewaySessionId:id,createdAt:stamp});
async function fixture(options:{agents?:unknown[];resources?:Resource[];principal?:Principal;error?:Error;now?:()=>number}={}){
 const {NativeHistoryDiscovery}=await import('./native-history.js');
 const adopted:unknown[][]=[];const bindings:SessionBinding[]=[];let lists=0;
 const client={async me(){return options.principal??principal;},async listResources(){return options.resources??[workspace];},async listBindings(){return bindings;},async adoptNativeHistory(...args:unknown[]){adopted.push(args);if(options.error)throw options.error;const input=args[1] as {sessionId:string};const item=binding(input.sessionId);bindings.push(item);return {binding:item,sync:{imported:1,bindings:1,errors:[]}};}};
 const discovery=new NativeHistoryDiscovery(client,config,{list:async()=>{lists++;return options.agents??[agent()];}},options.now);
 return {discovery,adopted,bindings,get lists(){return lists;}};
}

test('native discovery admits a new session in an explicitly registered workspace without runtime work',async()=>{
 const f=await fixture();const first=await f.discovery.tick();
 assert.equal(first.adopted,1);assert.deepEqual(f.adopted,[['source',{nativeWorkspaceId:'w1',agent:'claude',sessionId:'session-1'}]]);
 assert.equal((await f.discovery.tick()).adopted,0);assert.equal(f.adopted.length,1);
});
test('native discovery follows exact changed sessions and retains previous bindings',async()=>{
 const agents=[agent()];const f=await fixture({agents});await f.discovery.tick();agents[0]=agent('session-2');await f.discovery.tick();
 assert.deepEqual(f.bindings.map(b=>b.gatewaySessionId),['session-1','session-2']);
});
test('native discovery extracts only a known native transcript filename identity without reading its contents',async()=>{
 const id='01a15156-94e4-73b1-87c9-827f41df5fe6';const f=await fixture({agents:[{workspace_id:'w1',agent_session:{source:'herdr:codex',agent:'codex',kind:'path',value:`/controlled/2026-10-19T00-00-00_${id}.jsonl`}}]});
 await f.discovery.tick();assert.deepEqual(f.adopted,[['source',{nativeWorkspaceId:'w1',agent:'codex',sessionId:id}]]);
});
test('native discovery recognizes the authoritative Codex rollout UUID filename',async()=>{
 const id='019eb020-4f0a-7b41-8acb-74bb5e72cd31';const f=await fixture({agents:[{workspace_id:'w1',agent_session:{source:'herdr:codex',agent:'codex',kind:'path',value:`/sessions/2026/10/19/rollout-2026-10-19T12-30-00-${id}.jsonl`}}]});
 await f.discovery.tick();assert.deepEqual(f.adopted,[['source',{nativeWorkspaceId:'w1',agent:'codex',sessionId:id}]]);
});

test('native discovery skips unknown ambiguous disabled foreign and ungranted workspace mappings',async()=>{
 for(const resources of [[],[{...workspace,enabled:false}],[{...workspace,ownerId:'foreign'}],[{...workspace,parentId:'denied'}],[{...workspace,config:{...workspace.config,sourceId:'other'}}],[workspace,{...workspace,id:'other',parentId:'second'}]]){
  const f=await fixture({resources});await f.discovery.tick();assert.equal(f.adopted.length,0);
 }
 const f=await fixture({agents:[agent('session','unknown'),{workspace_id:'w1',agent_session:{source:'herdr:pi',agent:'pi',kind:'path',value:'/controlled/not-an-authoritative-session.txt'}}]});await f.discovery.tick();assert.equal(f.adopted.length,0);
});
test('native discovery does not repeat an uncertain admission and reconciles a returned binding',async()=>{
 const f=await fixture({error:new AnywhereApiError('unavailable','Unknown mutation outcome')});await f.discovery.tick();await f.discovery.tick();assert.equal(f.adopted.length,1);
 f.bindings.push(binding());const result=await f.discovery.tick();assert.equal(result.uncertain,0);assert.equal(f.adopted.length,1);
});
test('native discovery backs off not-yet-recorded sessions and later retries without changing gateway identity',async()=>{
 let now=1000;const f=await fixture({error:new AnywhereApiError('HISTORY_NOT_FOUND','Not yet recorded',404),now:()=>now});
 await f.discovery.tick();await f.discovery.tick();assert.equal(f.adopted.length,1);now+=29999;await f.discovery.tick();assert.equal(f.adopted.length,1);now+=1;await f.discovery.tick();assert.equal(f.adopted.length,2);
});
test('native discovery rejects mismatched source identity before reading native metadata',async()=>{
 const f=await fixture({principal:{...principal,subjectId:'other'}});await assert.rejects(f.discovery.tick(),/source identity/i);assert.equal(f.lists,0);
});
