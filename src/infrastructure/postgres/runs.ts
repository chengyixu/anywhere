import type { PoolClient } from 'pg';
import { RunInputSchema, RuntimeResultSchema, SocialExecutionSchema, type Principal, type Resource, type Run, type RunInput, type RuntimeTask, type RuntimeResult } from '../../contracts/index.js';
import { ContextStore } from './context.js';
import { fail, fingerprint, id, now } from './base.js';

const terminal = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'unknown']);
export class RunStore extends ContextStore {
  protected async runtimeTarget(c: PoolClient, p: Principal, targetId: string, mode: Run['mode']): Promise<{target:Resource;source:Resource}> {
    const target = await this.resource(c,p,targetId);
    const sourceId = target.kind === 'workspace' ? target.config.sourceId : target.id;
    if (typeof sourceId !== 'string') return fail('INVALID_TARGET','Runtime workspace requires a registered source');
    const source = await this.resource(c,p,sourceId);
    await this.activeAncestry(c,p,sourceId);
    if (source.kind !== 'source' || !source.enabled || !target.enabled) return fail('RUNTIME_UNAVAILABLE','Selected runtime is unavailable',503);
    const capability = mode === 'attach' ? 'terminal.attach' : 'runtime.prompt';
    if (target.kind === 'workspace' && target.capabilities.length && !target.capabilities.includes(capability)) return fail('CAPABILITY_UNAVAILABLE','Runtime target does not expose the selected action',409);
    if (!source.capabilities.includes(capability)) return fail('CAPABILITY_UNAVAILABLE','Runtime does not expose the selected action',409);
    if (typeof target.config.nativeTargetId !== 'string') return fail('INVALID_TARGET','Explicit native target is required');
    return {target,source};
  }
  protected async insertRun(c: PoolClient, principal: Principal, input: RunInput): Promise<{run:Run;duplicate:boolean}> {
    await this.threadAccess(c,principal,input.threadId);
    if (input.mode !== 'discuss' && input.targetId) await this.runtimeTarget(c,principal,input.targetId,input.mode);
    const hash = fingerprint(input);
    const time = now();
    const run: Run = {...input,id:id(),ownerId:principal.ownerId,output:'',state:'queued',createdAt:time,updatedAt:time};
    const inserted = await c.query('INSERT INTO runs(id,owner_id,thread_id,request_id,state,fingerprint,data,principal) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,request_id) DO NOTHING RETURNING id',[run.id,run.ownerId,run.threadId,run.requestId,run.state,hash,run,principal]);
    if (inserted.rowCount) return {run,duplicate:false};
    const result = await c.query<{data:Run;fingerprint:string}>('SELECT data,fingerprint FROM runs WHERE owner_id=$1 AND request_id=$2',[principal.ownerId,input.requestId]);
    const previous = result.rows[0]!;
    if (previous.fingerprint !== hash) return fail('REQUEST_CONFLICT','Request identity already names different work',409);
    return {run:previous.data,duplicate:true};
  }
  async createRun(principal: Principal, value: RunInput) { const input=RunInputSchema.parse(value); return this.tx(c=>this.insertRun(c,principal,input)); }
  async getRun(principal: Principal, runId: string): Promise<Run> {
    return this.tx(async c=>{
      const run=(await c.query<{data:Run}>('SELECT data FROM runs WHERE id=$1 AND owner_id=$2',[runId,principal.ownerId])).rows[0]?.data;
      if (!run) return fail('NOT_FOUND','Run not found',404);
      await this.threadAccess(c,principal,run.threadId);
      return run;
    });
  }
  async listRuns(principal: Principal, threadId?: string, requestId?: string): Promise<Run[]> {
    return this.tx(async c=>{
      const r=await c.query<{data:Run}>(`SELECT r.data FROM runs r JOIN resources t ON t.id=r.thread_id WHERE r.owner_id=$1 AND ($2 OR EXISTS(SELECT 1 FROM social_routes sr WHERE sr.id=$3 AND sr.owner_id=r.owner_id AND sr.thread_id=r.thread_id)) AND ($4::text IS NULL OR r.thread_id=$4) AND ($5::text IS NULL OR r.request_id=$5) AND (t.data->>'enabled')::boolean ORDER BY r.created_at,r.id LIMIT 500`,[principal.ownerId,principal.admin,principal.subjectId,threadId??null,requestId??null]);
      return r.rows.map(x=>x.data);
    });
  }
  async authorizeRun(runId:string):Promise<Principal>{return this.tx(c=>this.authorizedRun(c,runId));}
  protected async authorizedRun(c:PoolClient,runId:string):Promise<Principal>{
    const row=(await c.query<{principal:Principal;data:Run}>('SELECT principal,data FROM runs WHERE id=$1',[runId])).rows[0];
    if(!row)return fail('NOT_FOUND','Run not found',404);let p=row.principal;
    if(p.grantId){const grant=(await c.query<{principal:Principal}>('SELECT principal FROM tokens WHERE id=$1 AND revoked=false',[p.grantId])).rows[0];if(!grant)return fail('FORBIDDEN','The submitting grant was revoked',403);p={...grant.principal,grantId:p.grantId};}
    const input=(await c.query<{data:import('../../contracts/index.js').SocialInput}>('SELECT data FROM social_inputs WHERE run_id=$1',[runId])).rows[0];
    if(input){
      const route=await c.query<{id:string;data:Resource}>(`SELECT sr.id,binding.data FROM social_routes sr JOIN resources binding ON binding.id=sr.id JOIN resources connection ON connection.id=sr.connection_id WHERE sr.owner_id=$1 AND sr.connection_id=$2 AND sr.sender_id=$3 AND sr.chat_id=$4 AND sr.topic_id=$5 AND sr.topic_kind=$6 AND sr.thread_id=$7 AND (binding.data->>'enabled')::boolean AND (connection.data->>'enabled')::boolean`,[p.ownerId,input.data.connectionId,input.data.senderId,input.data.chatId,input.data.topicId??'',input.data.topicKind??'',row.data.threadId]);
      const binding=route.rows[0];if(!binding)return fail('FORBIDDEN','The social conversation grant was revoked',403);
      const execution=SocialExecutionSchema.parse(binding.data.config.execution??{});
      if(execution.mode==='work'&&execution.targetId){
        p={...p,subjectId:binding.id,admin:false};
        await this.runtimeTarget(c,p,execution.targetId,'work');
      }else p={...p,subjectId:binding.id,admin:true};
    }
    const subject=await c.query('SELECT id FROM resources WHERE id=$1 AND owner_id=$2',[p.subjectId,p.ownerId]);
    if(subject.rowCount)await this.activeAncestry(c,p,p.subjectId);
    await this.threadAccess(c,p,row.data.threadId);
    return p;
  }
  async claimRun(): Promise<Run|null> {
    return this.tx(async c=>{
      await c.query("SELECT pg_advisory_xact_lock(hashtext('anywhere:claim-run'))");
      const row=(await c.query<{id:string;data:Run}>(`SELECT r.id,r.data FROM runs r JOIN resources t ON t.id=r.thread_id WHERE r.state='queued' AND (t.data->>'enabled')::boolean AND (NOT(r.principal ? 'grantId') OR EXISTS(SELECT 1 FROM tokens grant_token WHERE grant_token.id=r.principal->>'grantId' AND grant_token.revoked=false)) AND NOT EXISTS(SELECT 1 FROM social_inputs si WHERE si.run_id=r.id AND NOT EXISTS(SELECT 1 FROM social_routes sr JOIN resources sb ON sb.id=sr.id JOIN resources sc ON sc.id=sr.connection_id WHERE sr.connection_id=si.connection_id AND sr.sender_id=si.data->>'senderId' AND sr.chat_id=si.data->>'chatId' AND sr.topic_id=coalesce(si.data->>'topicId','') AND sr.topic_kind=coalesce(si.data->>'topicKind','') AND sr.thread_id=r.thread_id AND (sb.data->>'enabled')::boolean AND (sc.data->>'enabled')::boolean)) AND NOT EXISTS(SELECT 1 FROM runs active WHERE active.owner_id=r.owner_id AND active.thread_id=r.thread_id AND active.state='running') ORDER BY r.created_at,r.id FOR UPDATE OF r SKIP LOCKED LIMIT 1`)).rows[0];
      if (!row) return null;
      const run={...row.data,state:'running' as const,updatedAt:now()};
      await c.query("UPDATE runs SET state='running',data=$2,updated_at=now() WHERE id=$1",[run.id,run]);
      return run;
    });
  }
  protected async transitionRun(c:PoolClient,runId:string,state:Run['state'],output:string,error?:string):Promise<Run> {
    const old=(await c.query<{data:Run}>('SELECT data FROM runs WHERE id=$1 FOR UPDATE',[runId])).rows[0]?.data;
    if(!old) return fail('NOT_FOUND','Run not found',404);
    if(terminal.has(old.state)) {
      if(old.state===state&&old.output===output&&old.error===error)return old;
      return fail('INVALID_RUN_STATE','Completed or uncertain runs cannot be restarted implicitly',409);
    }
    if(state==='cancelled'&&old.state==='running'&&(old.mode==='attach'||(old.mode==='work'&&old.targetId)))return fail('NATIVE_CANCEL_UNAVAILABLE','Native execution has no acknowledged cancellation protocol; inspect the target before continuing',409);
    if(state==='queued'||state==='running')return fail('INVALID_RUN_STATE','Only worker claim can begin execution',409);
    const run:Run={...old,state,output,updatedAt:now(),...(error?{error}:{})};
    await c.query('UPDATE runs SET state=$2,data=$3,updated_at=now() WHERE id=$1',[runId,state,run]);
    return run;
  }
  async updateRun(runId:string,state:Run['state'],output:string,error?:string){return this.tx(c=>this.transitionRun(c,runId,state,output,error));}
  async recoverRuns():Promise<number>{return this.tx(async c=>{
    const rows=await c.query<{data:Run}>("SELECT data FROM runs WHERE state='running' FOR UPDATE");
    for(const {data:run} of rows.rows)await this.transitionRun(c,run.id,'unknown',run.output,'Execution was interrupted; inspect before resubmitting');
    await c.query("UPDATE runtime_tasks SET state='unknown' WHERE state='claimed'");
    await c.query("UPDATE deliveries SET state='unknown',error='Delivery interrupted; do not blindly repeat' WHERE state='sending'");
    return rows.rowCount??0;
  });}
  async enqueueRuntime(run:Run,preparedInput=run.input):Promise<void>{await this.tx(async c=>{
    const p:Principal={ownerId:run.ownerId,subjectId:'worker',admin:true};
    const {source}=await this.runtimeTarget(c,p,run.targetId!,run.mode);
    const stored=(await c.query<{data:Run}>('SELECT data FROM runs WHERE id=$1 FOR UPDATE',[run.id])).rows[0]?.data;
    if(!stored||stored.state!=='running')return fail('INVALID_RUN_STATE','Runtime dispatch requires a running request',409);
    const task:RuntimeTask={id:id(),runId:run.id,targetId:run.targetId!,input:preparedInput,mode:run.mode==='attach'?'attach':'work'};
    await c.query('INSERT INTO runtime_tasks(id,run_id,source_id,data) VALUES($1,$2,$3,$4) ON CONFLICT(run_id) DO NOTHING',[task.id,run.id,source.id,task]);
  });}
  protected async sourcePrincipal(c:PoolClient,p:Principal,sourceId:string){
    if(p.subjectId!==sourceId)return fail('FORBIDDEN','Connector credential must name this source',403);
    const source=await this.resource(c,p,sourceId);
    await this.activeAncestry(c,p,sourceId);
    if(source.kind!=='source'||!source.enabled)return fail('FORBIDDEN','Enabled source required',403);
  }
  async claimRuntime(p:Principal,sourceId:string):Promise<RuntimeTask|null>{return this.tx(async c=>{
    await this.sourcePrincipal(c,p,sourceId);
    const row=(await c.query<{id:string;data:RuntimeTask;run:Run}>(`SELECT task.id,task.data,r.data AS run FROM runtime_tasks task JOIN runs r ON r.id=task.run_id WHERE task.source_id=$1 AND task.state='pending' AND r.owner_id=$2 AND r.state='running' ORDER BY task.created_at FOR UPDATE OF task SKIP LOCKED LIMIT 1`,[sourceId,p.ownerId])).rows[0];
    if(!row)return null;
    await this.authorizedRun(c,row.run.id);
    await this.runtimeTarget(c,p,row.data.targetId,row.data.mode);
    await c.query("UPDATE runtime_tasks SET state='claimed' WHERE id=$1",[row.id]);return row.data;
  });}
  async completeRuntime(p:Principal,sourceId:string,taskId:string,value:RuntimeResult):Promise<Run>{const result=RuntimeResultSchema.parse(value);return this.tx(async c=>{
    await this.sourcePrincipal(c,p,sourceId);
    const row=(await c.query<{run_id:string;state:string;result:RuntimeResult|null}>('SELECT task.run_id,task.state,task.result FROM runtime_tasks task JOIN runs r ON r.id=task.run_id WHERE task.id=$1 AND task.source_id=$2 AND r.owner_id=$3 FOR UPDATE OF task',[taskId,sourceId,p.ownerId])).rows[0];
    if(!row)return fail('FORBIDDEN','Runtime task is not owned by this connector',403);
    const run=(await c.query<{data:Run}>('SELECT data FROM runs WHERE id=$1',[row.run_id])).rows[0]!.data;
    if(row.result){if(fingerprint(row.result)!==fingerprint(result))return fail('RUNTIME_RESULT_CONFLICT','Runtime result has already been recorded',409);return run;}
    if(row.state!=='claimed')return fail('INVALID_RUN_STATE','Task must be claimed before result admission',409);
    const completed=await this.transitionRun(c,row.run_id,result.state,result.output,result.error);
    await c.query('UPDATE runtime_tasks SET state=$2,result=$3 WHERE id=$1',[taskId,result.state,result]);return completed;
  });}
}
