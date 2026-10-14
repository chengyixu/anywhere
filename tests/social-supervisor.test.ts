import test from 'node:test';import assert from 'node:assert/strict';
import type { Principal, Resource, Run } from '../src/contracts/index.js';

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
