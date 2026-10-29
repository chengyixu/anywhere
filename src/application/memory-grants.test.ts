import test from 'node:test';
import assert from 'node:assert/strict';
import {AnywhereService} from './service.js';
import type {ContextItem,Principal,Run} from '../contracts/index.js';
import type {Store} from '../domain/ports.js';
const stamp='2026-10-19T00:00:00.000Z';
for(const mode of ['discuss','work'] as const)test(`${mode} rejects prepared evidence that belongs to another owner`,async()=>{
 const run:Run={id:'run',ownerId:'owner',threadId:'thread',requestId:'r',input:'Any new work?',mode,state:'running',output:'',createdAt:stamp,updatedAt:stamp};
 const p:Principal={ownerId:'owner',subjectId:'source',admin:false};
 const item:ContextItem={id:'evidence',ownerId:'different-owner',threadId:'private-thread',sourceId:'source',nativeSessionId:'native',archiveId:'a',role:'user',text:'Cross-owner evidence must be denied',sequence:1,occurredAt:stamp,cut:false,metadata:{}};
 let dispatched=false,enqueued=false,finished:Run|undefined;
 const store={
  async claimRun(){return run;},async authorizeRun(){return p;},async ownerPrincipals(){return[{ownerId:'owner',subjectId:'owner',admin:true}];},async searchLexical(){return[{item,score:1,methods:['lexical']}];},
  async recentContext(){return[];},async fetchContext(){return[item];},
  async listResources(_principal:Principal,kind?:string){return kind==='source'?[{id:'source',ownerId:'owner',kind:'source',name:'source',enabled:true,config:{hostedThreadId:'thread'},capabilities:[],revision:1,createdAt:stamp,updatedAt:stamp}]:[];},
  async authenticate(){return p;},
  async createBinding(){return{gatewaySessionId:'g'};},async enqueueRuntime(){enqueued=true;},
  async updateRun(_id:string,state:Run['state'],output:string,error?:string){finished={...run,state,output,error};return finished;},
 };
 const service=new AnywhereService({store:store as unknown as Store,agent:{async run(){dispatched=true;return'unsafe';}}});
 assert.equal(await service.tick(),true);assert.equal(dispatched,false);assert.equal(enqueued,false);assert.equal(finished?.state,'failed');assert.match(finished?.error??'',/Memory evidence is outside the authenticated owner/);
});
