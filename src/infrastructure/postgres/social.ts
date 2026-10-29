import type { PoolClient } from 'pg';
import { SocialBindingInputSchema, SocialExecutionSchema, SocialInputSchema, type Principal, type Resource, type Run, type SocialBindingInput, type SocialInput } from '../../contracts/index.js';
import type { SocialAdmission } from '../../domain/ports.js';
import { fail, fingerprint, id, now, requireAdmin } from './base.js';
import { RunStore } from './runs.js';

type Route = {id:string;owner_id:string;connection_id:string;sender_id:string;chat_id:string;topic_id:string;topic_kind:string;project_id:string;thread_id:string;grant_subject_id:string};
export class SocialStore extends RunStore {
  private execution(value:unknown){const result=SocialExecutionSchema.safeParse(value??{});if(!result.success)return fail('INVALID_SOCIAL_EXECUTION','Select Discuss or Work; Work defaults to remote Pi');return result.data;}
  protected override async validateResourceUpdate(c:PoolClient,p:Principal,previous:Resource,resource:Resource):Promise<void>{
    if(previous.kind!=='social')return;
    const route=(await c.query<Route>('SELECT * FROM social_routes WHERE id=$1',[previous.id])).rows[0];
    if(!route){if('connectionId' in resource.config)return fail('BINDING_CONFLICT','Create conversation routes through social binding');return;}
    const config=resource.config;
    if(resource.parentId!==route.project_id||config.connectionId!==route.connection_id||config.senderId!==route.sender_id||config.chatId!==route.chat_id||config.threadId!==route.thread_id||(config.topicId??'')!==route.topic_id||(config.topicKind??'')!==route.topic_kind)return fail('BINDING_CONFLICT','Conversation identity and destination cannot change through a resource edit',409);
    const execution=this.execution(config.execution);
    if(resource.enabled&&execution.mode==='work'&&execution.targetId)await this.runtimeTarget(c,p,route.project_id,execution.targetId,'work');
  }
  private async socialRoute(c:PoolClient,input:Pick<SocialInput,'connectionId'|'platform'|'senderId'|'chatId'|'topicId'|'topicKind'>):Promise<{route:Route;p:Principal}> {
    const connection=(await c.query<{data:Resource}>('SELECT data FROM resources WHERE id=$1',[input.connectionId])).rows[0]?.data;
    if(!connection||connection.kind!=='social'||!connection.enabled||connection.config.removed===true||connection.config.platform!==input.platform)return fail('SOCIAL_DISABLED','Social connection is unavailable',403);
    const route=(await c.query<Route>(`SELECT route.* FROM social_routes route JOIN resources binding ON binding.id=route.id WHERE route.connection_id=$1 AND route.sender_id=$2 AND route.chat_id=$3 AND route.topic_id=$4 AND route.topic_kind=$5 AND (binding.data->>'enabled')::boolean AND NOT coalesce((binding.data->'config'->>'removed')::boolean,false)`,[input.connectionId,input.senderId,input.chatId,input.topicId??'',input.topicKind??''])).rows[0];
    if(!route)return fail('SOCIAL_UNBOUND','Sender and conversation require an approved project binding',403);
    const binding=await this.resource(c,{ownerId:route.owner_id,subjectId:route.grant_subject_id,admin:true,projectIds:[]},route.id);
    const p:Principal={ownerId:route.owner_id,subjectId:route.id,admin:false,projectIds:[route.project_id]};
    await this.projectThread(c,p,route.project_id,route.thread_id);
    return {route,p};
  }
  async resolveSocialScope(input:Pick<SocialInput,'connectionId'|'platform'|'senderId'|'chatId'|'topicId'|'topicKind'>):Promise<{principal:Principal;projectId:string;threadId:string}>{
    return this.tx(async c=>{const {route,p}=await this.socialRoute(c,input);return {principal:p,projectId:route.project_id,threadId:route.thread_id};});
  }
  async authorizeSocial(input:Pick<SocialInput,'connectionId'|'platform'|'senderId'|'chatId'|'topicId'|'topicKind'>):Promise<boolean>{
    try{await this.tx(c=>this.socialRoute(c,input));return true;}catch(error){if(error instanceof Error&&'status' in error&&error.status===403)return false;throw error;}
  }
  async bindSocial(principal:Principal,value:SocialBindingInput):Promise<Resource>{
    requireAdmin(principal);const input=SocialBindingInputSchema.parse(value);
    return this.tx(async c=>{
      await this.projectThread(c,principal,input.projectId,input.threadId);
      const connection=await this.resource(c,principal,input.connectionId);
      if(connection.kind!=='social'||!connection.enabled||!['telegram','wechat'].includes(String(connection.config.platform)))return fail('SOCIAL_DISABLED','Enabled social connection required',403);
      const execution=this.execution(input.execution);
      if(execution.mode==='work'&&execution.targetId)await this.runtimeTarget(c,principal,input.projectId,execution.targetId,'work');
      const key=[input.connectionId,input.senderId,input.chatId,input.topicId??'',input.topicKind??''];
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(key)]);
      const old=(await c.query<Route>('SELECT * FROM social_routes WHERE connection_id=$1 AND sender_id=$2 AND chat_id=$3 AND topic_id=$4 AND topic_kind=$5',key)).rows[0];
      if(old){
        const previous=(await c.query<{data:Resource}>('SELECT data FROM resources WHERE id=$1 FOR UPDATE',[old.id])).rows[0]!.data;
        if(previous.config.removed===true||!previous.enabled){
          const restored={...previous,parentId:input.projectId,enabled:true,revision:previous.revision+1,updatedAt:now(),config:{connectionId:input.connectionId,senderId:input.senderId,chatId:input.chatId,threadId:input.threadId,...(input.execution?{execution}:{}),...(input.topicId?{topicId:input.topicId}:{}),...(input.topicKind?{topicKind:input.topicKind}:{})}};
          await c.query('UPDATE resources SET data=$2,parent_id=$3 WHERE id=$1',[old.id,restored,input.projectId]);
          await c.query('UPDATE social_routes SET project_id=$2,thread_id=$3,grant_subject_id=$4 WHERE id=$1',[old.id,input.projectId,input.threadId,principal.subjectId]);return restored;
        }
        if(old.project_id!==input.projectId||old.thread_id!==input.threadId)return fail('BINDING_CONFLICT','Conversation is already bound to a different thread',409);
        if(input.execution&&fingerprint(this.execution(previous.config.execution))!==fingerprint(execution))return fail('REVISION_CONFLICT','Edit the existing conversation execution with its current revision',409);
        return previous;
      }
      const resource:Resource={id:id(),ownerId:principal.ownerId,kind:'social',name:`Conversation ${input.chatId}`,parentId:input.projectId,enabled:true,config:{connectionId:input.connectionId,senderId:input.senderId,chatId:input.chatId,...(input.topicId?{topicId:input.topicId}:{}),...(input.topicKind?{topicKind:input.topicKind}:{}),threadId:input.threadId,...(input.execution?{execution}:{})},capabilities:['context.search','runs.submit'],revision:1,createdAt:now(),updatedAt:now()};
      await c.query('INSERT INTO resources(id,owner_id,kind,parent_id,data) VALUES($1,$2,$3,$4,$5)',[resource.id,resource.ownerId,resource.kind,resource.parentId,resource]);
      await c.query('INSERT INTO social_routes(id,owner_id,connection_id,sender_id,chat_id,topic_id,topic_kind,project_id,thread_id,grant_subject_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[resource.id,principal.ownerId,...key,input.projectId,input.threadId,principal.subjectId]);
      return resource;
    });
  }
  async admitSocial(value:SocialInput):Promise<SocialAdmission>{const input=SocialInputSchema.parse(value);return this.tx(async c=>{
    const {route,p}=await this.socialRoute(c,input);
    const key=`${input.connectionId}:${input.eventId}`;
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
    const old=(await c.query<{run_id:string;fingerprint:string}>('SELECT run_id,fingerprint FROM social_inputs WHERE connection_id=$1 AND event_id=$2',[input.connectionId,input.eventId])).rows[0];
    const hash=fingerprint(input);
    if(old){
      if(old.fingerprint!==hash)return fail('SOCIAL_EVENT_CONFLICT','Event identity was reused with different input',409);
      const run=(await c.query<{data:Run}>('SELECT data FROM runs WHERE id=$1 AND owner_id=$2 AND project_id=$3 AND thread_id=$4',[old.run_id,p.ownerId,route.project_id,route.thread_id])).rows[0]?.data;
      if(!run)return fail('SOCIAL_EVENT_REBOUND','Previously admitted social event belongs to another conversation binding',409);
      return {run,duplicate:true};
    }
    for(const attachmentId of input.attachmentIds??[]){
      const attachment=await c.query('SELECT id FROM attachments WHERE id=$1 AND owner_id=$2 AND project_id=$3 AND thread_id=$4',[attachmentId,p.ownerId,route.project_id,route.thread_id]);
      if(!attachment.rowCount)return fail('FORBIDDEN','Attachment belongs to another conversation or is unavailable',403);
    }
    const binding=await this.resource(c,p,route.id);
    const execution=this.execution(binding.config.execution);
    const admission=await this.insertRun(c,p,{projectId:route.project_id,threadId:route.thread_id,input:input.text.trim()?input.text:'Please consider the attached file.',...(input.attachmentIds?{attachmentIds:input.attachmentIds}:{}),requestId:`social_${fingerprint(key)}`,...execution});
    await c.query('INSERT INTO social_inputs(connection_id,event_id,fingerprint,run_id,data) VALUES($1,$2,$3,$4,$5)',[input.connectionId,input.eventId,hash,admission.run.id,input]);
    await c.query('INSERT INTO deliveries(id,connection_id,run_id,route_id,chat_id,reply_state) VALUES($1,$2,$3,$4,$5,$6)',[id(),input.connectionId,admission.run.id,route.id,input.chatId,{...input.replyState,senderId:input.senderId,...(input.topicId?{topicId:input.topicId}:{}),...(input.topicKind?{topicKind:input.topicKind}:{})}]);
    return admission;
  });}
  async pendingDeliveries():Promise<Array<{id:string;connectionId:string;chatId:string;run:Run;replyState:Record<string,unknown>}>>{return this.tx(async c=>{
    const rows=await c.query<{id:string;connection_id:string;chat_id:string;reply_state:Record<string,unknown>;data:Run}>(`SELECT d.id,d.connection_id,d.chat_id,d.reply_state,r.data FROM deliveries d JOIN runs r ON r.id=d.run_id JOIN resources connection ON connection.id=d.connection_id JOIN resources binding ON binding.id=d.route_id JOIN resources p ON p.id=r.project_id JOIN resources t ON t.id=r.thread_id WHERE d.state='pending' AND r.state IN ('completed','failed','unknown','cancelled') AND (connection.data->>'enabled')::boolean AND (binding.data->>'enabled')::boolean AND binding.parent_id=r.project_id AND binding.data->'config'->>'threadId'=r.thread_id AND (p.data->>'enabled')::boolean AND (t.data->>'enabled')::boolean ORDER BY d.created_at FOR UPDATE OF d SKIP LOCKED LIMIT 20`);
    for(const row of rows.rows)await c.query("UPDATE deliveries SET state='sending' WHERE id=$1",[row.id]);
    return rows.rows.map(row=>({id:row.id,connectionId:row.connection_id,chatId:row.chat_id,run:row.data,replyState:row.reply_state}));
  });}
  async finishDelivery(deliveryId:string,state:'accepted'|'failed'|'unknown',externalId?:string,error?:string):Promise<void>{await this.tx(async c=>{
    const result=await c.query('UPDATE deliveries SET state=$2,external_id=$3,error=$4 WHERE id=$1 AND state=\'sending\' RETURNING id',[deliveryId,state,externalId??null,error??null]);
    if(!result.rowCount)return fail('DELIVERY_CONFLICT','Delivery is no longer in the sending state',409);
  });}
}
