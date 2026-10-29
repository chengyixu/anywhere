import type { Principal, Resource, Run } from '../../contracts/index.js';
import type { ChannelStatus, SendRequest, SendOutcome } from '../../channels/types.js';

// Connector results can contain arbitrary error text. Only exact known messages are safe to forward.
const safeRunErrors=new Set([
 'Hosted Pi is not configured',
 'Pi requires an authorized Magpie session binding',
 'The configured Magpie model is unavailable',
 'Magpie discussion request failed',
 'Pi discussion execution failed',
 'Operation failed at an external or storage boundary',
 'All requested retrieval backends are unavailable',
 'Memory project grant was revoked',
 'Referenced attachment is unavailable',
 'Attachment belongs to another conversation',
 'Run cancelled',
 'Discussion cancelled or timed out',
 'Cancelled by owner',
 'Execution was interrupted; inspect before resubmitting',
 'Native agent is not ready; input was not sent.',
 'Native agent readiness is unknown; input was not sent. Do not resubmit automatically.',
 'Native agent requires intervention.',
]);

function runReply(run:Run):string{
 if(run.state==='completed')return run.output;
 const reason=run.error&&safeRunErrors.has(run.error)?`\nReason: ${run.error}`:'';
 const inspection=run.mode==='attach'||(run.mode==='work'&&run.targetId)?'Inspect the target and the run':'Inspect the run';
 return `Anywhere ${run.mode}: ${run.state}. Run ${run.id.slice(0,256)}.${reason}\n${inspection} in Anywhere before submitting more work.${run.state==='unknown'?' Do not resubmit automatically.':''}`;
}

interface SocialService {
 listResources(p:Principal,kind:'social'):Promise<Resource[]>;
 pendingDeliveries():Promise<Array<{id:string;connectionId:string;chatId:string;run:Run;replyState:Record<string,unknown>}>>;
 finishDelivery(id:string,state:'accepted'|'failed'|'unknown',externalId?:string,error?:string):Promise<void>;
}
interface Manager {reconcile(resources:Resource[],options?:{poll?:boolean}):Promise<ChannelStatus[]>;status():ChannelStatus[];send(id:string,request:SendRequest):Promise<SendOutcome>;stop():Promise<void>;}
export function createSocialSupervisor(options:{principal:Principal;service:SocialService;manager:Manager;poll?:boolean}){
 let stopped=false;
 return {
  async tick(){
   if(stopped)return;
   const resources=await options.service.listResources(options.principal,'social');
   await options.manager.reconcile(resources,{poll:options.poll!==false});
   for(const delivery of await options.service.pendingDeliveries()){
    if(stopped){await options.service.finishDelivery(delivery.id,'unknown',undefined,'Supervisor stopped before delivery');continue;}
    const senderId=delivery.replyState.senderId;
    if(typeof senderId!=='string'){await options.service.finishDelivery(delivery.id,'failed',undefined,'DELIVERY_ROUTE_INVALID');continue;}
    const text=runReply(delivery.run);
    const request:SendRequest={deliveryId:delivery.id,senderId,chatId:delivery.chatId,text,...(typeof delivery.replyState.topicId==='string'?{topicId:delivery.replyState.topicId}:{}),...(typeof delivery.replyState.topicKind==='string'?{topicKind:delivery.replyState.topicKind}:{})};
    try{const result=await options.manager.send(delivery.connectionId,request);await options.service.finishDelivery(delivery.id,result.state,result.externalIds.length?result.externalIds.join(','):undefined,result.code);}
    catch{await options.service.finishDelivery(delivery.id,'unknown',undefined,'DELIVERY_OUTCOME_UNKNOWN');}
   }
  },
  status(){return options.manager.status();},
  async stop(){stopped=true;await options.manager.stop();},
 };
}
