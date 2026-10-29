import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {AnywhereApiError, type AnywhereClient} from '../client/index.js';
import {NativeSessionIdentitySchema, type NativeHistoryAdoptInput} from '../contracts/native-history.js';
import type {ConnectorConfig} from '../contracts/connector.js';

const AgentMetadataSchema=z.object({workspace_id:z.string().min(1),agent_session:NativeSessionIdentitySchema.nullable().optional()});
const InventorySchema=z.object({error:z.unknown().nullable().optional(),result:z.object({agents:z.array(AgentMetadataSchema)})});
type DiscoveryClient=Pick<AnywhereClient,'me'|'listResources'|'listBindings'|'adoptNativeHistory'>;
export interface NativeMetadataReader{list():Promise<unknown[]>;}
export interface NativeDiscoveryResult{adopted:number;unmapped:number;unavailable:number;uncertain:number;}

/** Metadata only: no native transcript reads or terminal input. */
export class HerdrMetadataReader implements NativeMetadataReader{
 constructor(private readonly config:ConnectorConfig){}
 async list():Promise<unknown[]>{
  if(!this.config.env?.HERDR_SOCKET_PATH?.startsWith('/'))throw new AnywhereApiError('configuration','Native memory discovery requires an explicit Herdr socket');
  try{
   const {stdout}=await promisify(execFile)(this.config.binary,['agent','list'],{env:{...this.config.env,HERDR_ENV:'1'},timeout:10000,maxBuffer:1024*1024,encoding:'utf8'});
   const parsed=InventorySchema.safeParse(JSON.parse(stdout));
   if(!parsed.success||parsed.data.error)throw new Error();
   return parsed.data.result.agents;
  }catch{throw new AnywhereApiError('native_metadata_unavailable','Native session metadata is unavailable');}
 }
}
function sessionId(identity:z.infer<typeof NativeSessionIdentitySchema>):string|undefined{
 if(identity.kind==='id')return identity.value;
 // Both installed Pi and Codex filename forms expose their native UUID, without reading the file.
 const suffix=/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl$/i;
 const name=identity.value.split(/[\\/]/).at(-1)??'';
 if(identity.agent==='codex'&&/^rollout-\d{4}-\d{2}-\d{2}T/.test(name))return name.match(suffix)?.[1];
 return identity.value.match(/(?:_|\/)([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl$/i)?.[1];
}
/** Reconcile authoritative native IDs with server-side registered workspace grants. */
export class NativeHistoryDiscovery{
 private readonly uncertain=new Set<string>();
 private readonly retryAfter=new Map<string,number>();
 private readonly attempts=new Map<string,number>();
 constructor(private readonly client:DiscoveryClient,private readonly config:ConnectorConfig,private readonly reader:NativeMetadataReader=new HerdrMetadataReader(config),private readonly now=Date.now){}
 async tick():Promise<NativeDiscoveryResult>{
  const principal=await this.client.me();
  if(principal.subjectId!==this.config.sourceId)throw new AnywhereApiError('forbidden','Native memory source identity does not match its configuration',403);
  const resources=await this.client.listResources('workspace');
  const mappings=new Map<string,Set<string>>();
  for(const r of resources){
   const workspace=r.config.nativeWorkspaceId;
   if(r.kind!=='workspace'||!r.enabled||r.ownerId!==principal.ownerId||r.config.sourceId!==this.config.sourceId||typeof workspace!=='string'||!r.parentId)continue;
   const projects=mappings.get(workspace)??new Set<string>();projects.add(r.parentId);mappings.set(workspace,projects);
  }
  for(const [workspace,projects]of mappings)if(projects.size!==1||(!principal.admin&&![...projects].every(id=>principal.projectIds.includes(id))))mappings.delete(workspace);
  const bindings=await this.client.listBindings();
  const known=new Set(bindings.filter(b=>b.ownerId===principal.ownerId&&b.sourceId===this.config.sourceId).map(b=>JSON.stringify([b.agent,b.gatewaySessionId])));
  for(const key of this.uncertain)if(known.has(key))this.uncertain.delete(key);
  const result:NativeDiscoveryResult={adopted:0,unmapped:0,unavailable:0,uncertain:0};
  const seen=new Set<string>();
  for(const value of await this.reader.list()){
   const parsed=AgentMetadataSchema.safeParse(value);
   if(!parsed.success||!parsed.data.agent_session){result.unmapped++;continue;}
   const {workspace_id:workspace,agent_session:identity}=parsed.data;
   const id=sessionId(identity),projects=mappings.get(workspace);
   if(!id||!projects||projects.size!==1){result.unmapped++;continue;}
   const key=JSON.stringify([identity.agent,id]);
   if(seen.has(key)||known.has(key))continue;seen.add(key);
   if(this.uncertain.has(key)||this.now()<(this.retryAfter.get(key)??0))continue;
   const input:NativeHistoryAdoptInput={nativeWorkspaceId:workspace,agent:identity.agent,sessionId:id};
   try{
    const accepted=await this.client.adoptNativeHistory(this.config.sourceId,input);
    known.add(key);this.attempts.delete(key);this.retryAfter.delete(key);result.adopted++;
    if(accepted.sync.errors.length)result.unavailable++;
   }catch(error){
    // An explicit denial/not-yet-recorded response can be reconsidered; an unknown mutation is never blindly replayed.
    if(error instanceof AnywhereApiError&&error.status>=400&&error.status<500){
     result.unavailable++;
     if(error.code==='HISTORY_NOT_FOUND'){
      const attempts=Math.min((this.attempts.get(key)??0)+1,8);this.attempts.set(key,attempts);
      this.retryAfter.set(key,this.now()+Math.min(3600000,30000*2**(attempts-1)));
     }
     continue;
    }
    this.uncertain.add(key);
   }
  }
  result.uncertain=this.uncertain.size;
  return result;
 }
}
