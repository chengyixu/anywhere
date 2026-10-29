import test from 'node:test';import assert from 'node:assert/strict';
import type { Principal, Resource, Run } from '../src/contracts/index.js';
import type { SendOutcome, SendRequest } from '../src/channels/types.js';
import { createSocialSupervisor } from '../src/infrastructure/channel-state/supervisor.js';

const principal:Principal={ownerId:'o',subjectId:'system',admin:true,projectIds:[]};
const failedRun:Run={id:'hosted-failure',ownerId:'o',projectId:'p',threadId:'t',requestId:'req',input:'private-user-input',output:'',mode:'work',state:'failed',createdAt:'2026-10-16T00:00:00Z',updatedAt:'2026-10-16T00:00:00Z'};

async function deliverRun(run:Run,outcome:SendOutcome|Error={state:'accepted',externalIds:['receipt']}){
 const sent:SendRequest[]=[],finished:unknown[][]=[];
 const manager={async reconcile(){return[];},status(){return[];},async send(_id:string,request:SendRequest){sent.push(request);if(outcome instanceof Error)throw outcome;return outcome;},async stop(){}};
 let taken=false;const service={async listResources(){return[];},async pendingDeliveries(){if(taken)return[];taken=true;return[{id:'d',connectionId:'c',chatId:'chat',run,replyState:{senderId:'sender',topicId:'topic',topicKind:'thread'}}];},async finishDelivery(...args:unknown[]){finished.push(args);}};
 const supervisor=createSocialSupervisor({principal,service,manager});
 try{await supervisor.tick();await supervisor.tick();}finally{await supervisor.stop();}
 assert.equal(sent.length,1);
 return {text:sent[0]!.text,request:sent[0]!,finished};
}

test('social supervisor reports a native failure or uncertain outcome without retry instructions',async()=>{
 for(const [state,error] of [
  ['failed','Native agent is not ready; input was not sent.'],
  ['unknown','Native agent readiness is unknown; input was not sent. Do not resubmit automatically.'],
  ['cancelled','Cancelled by owner'],
 ] as const){
  const {text,finished}=await deliverRun({...failedRun,id:`native-${state}`,targetId:'native',state,error});
  assert.match(text,new RegExp(state));assert.match(text,new RegExp(`Run native-${state}`));
  assert.ok(text.includes(error));assert.match(text,/Inspect the target and the run/);
  if(state==='unknown')assert.match(text,/Do not resubmit automatically\./);
  assert.deepEqual(finished,[['d','accepted','receipt',undefined]]);
 }
});

test('social supervisor reports hosted failures with safe reasons and run identifiers',async()=>{
 for(const mode of ['work','discuss'] as const){
  for(const error of ['Hosted Pi is not configured','The configured Magpie model is unavailable','Operation failed at an external or storage boundary','All requested retrieval backends are unavailable']){
   const {text}=await deliverRun({...failedRun,mode,error});
   assert.match(text,new RegExp(`Anywhere ${mode}: failed`));assert.match(text,/Run hosted-failure/);
   assert.ok(text.includes(error));assert.match(text,/Inspect the run in Anywhere/);
   assert.doesNotMatch(text,/Inspect the target/);
  }
 }
});

test('social supervisor keeps target inspection for attach runs',async()=>{
 const {text}=await deliverRun({...failedRun,id:'attached-failure',mode:'attach',error:'Native agent requires intervention.'});
 assert.match(text,/Run attached-failure/);assert.match(text,/Native agent requires intervention\./);
 assert.match(text,/Inspect the target and the run/);
});

test('social supervisor reports unknown hosted outcomes without suggesting resubmission',async()=>{
 const {text}=await deliverRun({...failedRun,id:'hosted-unknown',state:'unknown',error:'Execution was interrupted; inspect before resubmitting'});
 assert.match(text,/work: unknown/);assert.match(text,/Run hosted-unknown/);
 assert.match(text,/Execution was interrupted/);assert.match(text,/Inspect the run in Anywhere/);
 assert.match(text,/Do not resubmit automatically\./);assert.doesNotMatch(text,/Inspect the target/);
});

test('social supervisor withholds arbitrary errors and bounds failure replies',async()=>{
 for(const error of [
  undefined,'',
  'Provider failed: Authorization: Bearer sk-social-secret; bot-token=123456:private',
  'Hosted Pi is not configured\nAuthorization: Bearer sk-social-secret',
  'Native agent is not ready; input was not sent. token=provider-secret',
  `Operation failed at an external or storage boundary${' '.repeat(10000)}sk-social-secret`,
  `untrusted-error-${'x'.repeat(10000)}`,
 ]){
  for(const targetId of [undefined,'native']){
   const {text}=await deliverRun({...failedRun,id:'private-failure',targetId,error,input:'private-user-input 请检查任务',output:'private-partial-output'});
   assert.match(text,/work: failed/);assert.match(text,/Run private-failure/);
   assert.match(text,targetId?/Inspect the target and the run/:/Inspect the run in Anywhere/);
   assert.doesNotMatch(text,/sk-social-secret|Bearer|bot-token|provider-secret|untrusted-error|private-user-input|private-partial-output|请检查任务/);
   if(error)assert.ok(!text.includes(error));
   assert.ok(text.length<800);
  }
 }
});

test('social supervisor preserves completed output and reply routing exactly',async()=>{
 const output='Answer\n\nTerminal observation: complete.';
 const {request}=await deliverRun({...failedRun,state:'completed',output,error:'Hosted Pi is not configured'});
 assert.deepEqual(request,{deliveryId:'d',senderId:'sender',chatId:'chat',topicId:'topic',topicKind:'thread',text:output});
});

test('social supervisor preserves delivery outcomes and never retries a thrown send',async()=>{
 for(const outcome of [
  {state:'accepted',externalIds:['first','second']},
  {state:'failed',externalIds:[],code:'SEND_REJECTED'},
  {state:'unknown',externalIds:[],code:'SEND_UNKNOWN'},
 ] satisfies SendOutcome[]){
  const {finished}=await deliverRun({...failedRun,error:'Hosted Pi is not configured'},outcome);
  assert.deepEqual(finished,[['d',outcome.state,outcome.externalIds.length?outcome.externalIds.join(','):undefined,outcome.code]]);
 }
 const {finished}=await deliverRun(failedRun,new Error('Bearer sk-social-secret'));
 assert.deepEqual(finished,[['d','unknown',undefined,'DELIVERY_OUTCOME_UNKNOWN']]);
});

test('social supervisor filters configured connections and preserves ambiguous delivery',async()=>{
  const {createSocialSupervisor}=await import('../src/infrastructure/channel-state/supervisor.js');
  const p:Principal={ownerId:'o',subjectId:'system',admin:true,projectIds:[]};
  const resource:Resource={id:'c',ownerId:'o',kind:'social',name:'bot',enabled:true,config:{platform:'telegram',credentialRef:'BOT'},capabilities:[],revision:1,createdAt:'2026-10-14T00:00:00.000Z',updatedAt:'2026-10-14T00:00:00.000Z'};
  const run:Run={id:'r',ownerId:'o',projectId:'p',threadId:'t',requestId:'req',input:'hello',output:'answer',mode:'discuss',state:'completed',createdAt:resource.createdAt,updatedAt:resource.updatedAt};
  let taken=false;const results:unknown[]=[];const configs:Resource[][]=[];
  const manager={async reconcile(r:Resource[]){configs.push(r);return[];},status(){return[];},async send(_id:string,request:unknown){assert.deepEqual(request,{deliveryId:'d',senderId:'sender',chatId:'chat',text:'answer'});return{state:'unknown' as const,externalIds:[],code:'SEND_UNKNOWN'};},async stop(){}};
  const service={async listResources(who:Principal){assert.deepEqual(who,p);return[resource];},async pendingDeliveries(){if(taken)return[];taken=true;return[{id:'d',connectionId:'c',chatId:'chat',run,replyState:{senderId:'sender'}}];},async finishDelivery(...args:unknown[]){results.push(args);}};
  const supervisor=createSocialSupervisor({principal:p,service,manager});await supervisor.tick();await supervisor.tick();
  assert.equal(configs.length,2);assert.deepEqual(results,[['d','unknown',undefined,'SEND_UNKNOWN']]);await supervisor.stop();
});
