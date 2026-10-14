import type { Principal, Resource, Run } from '../../contracts/index.js';
import type { ChannelStatus, SendRequest, SendOutcome } from '../../channels/types.js';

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
    const request:SendRequest={deliveryId:delivery.id,senderId,chatId:delivery.chatId,text:delivery.run.output,...(typeof delivery.replyState.topicId==='string'?{topicId:delivery.replyState.topicId}:{}),...(typeof delivery.replyState.topicKind==='string'?{topicKind:delivery.replyState.topicKind}:{})};
    try{const result=await options.manager.send(delivery.connectionId,request);await options.service.finishDelivery(delivery.id,result.state,result.externalIds.length?result.externalIds.join(','):undefined,result.code);}
    catch{await options.service.finishDelivery(delivery.id,'unknown',undefined,'DELIVERY_OUTCOME_UNKNOWN');}
   }
  },
  status(){return options.manager.status();},
  async stop(){stopped=true;await options.manager.stop();},
 };
}
