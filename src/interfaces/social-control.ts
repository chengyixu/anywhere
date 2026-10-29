import {randomUUID} from 'node:crypto';
import {TelegramCredentialInputSchema,type Principal,type Resource,type ResourcePatch} from '../contracts/index.js';
import {AppError} from '../domain/ports.js';
import {channelConfigFromResource} from '../channels/manager.js';
import type {ChannelConfig,ChannelStatus} from '../channels/types.js';
import type {WeixinQrResult} from '../channels/weixin-qr.js';

interface ControlStore{getResource(p:Principal,id:string):Promise<Resource>;updateResource(p:Principal,id:string,patch:ResourcePatch,revision:number):Promise<Resource>;}
interface ControlManager{status():ChannelStatus[];configure(config:ChannelConfig,options?:{poll?:boolean}):Promise<ChannelStatus>;remove(id:string):Promise<void>;}
interface Login{begin():Promise<WeixinQrResult>;poll(code?:string):Promise<WeixinQrResult>;cancel():void;}
export class SocialControl{
 readonly #logins=new Map<string,{owner:string;subject:string;connection:string;created:number;login:Login;revision:number;finalized?:WeixinQrResult;pending?:Promise<WeixinQrResult>}>();
 constructor(private readonly options:{store:ControlStore;manager:ControlManager;qrFactory:(resource:Resource)=>Login;telegramSetup?:(resource:Resource,token:string)=>Promise<{accountId:string;credentialRef:string}>}){}
 async credential(p:Principal,id:string,token:string):Promise<Resource>{
  const resource=await this.resource(p,id);
  if(resource.config.platform!=='telegram')throw new AppError('INVALID_CONNECTION','Telegram credential setup requires a Telegram connection');
  if(resource.enabled)throw new AppError('CONNECTION_ENABLED','Disable the connection before saving a credential',409);
  const parsed=TelegramCredentialInputSchema.safeParse({token});
  if(!parsed.success)throw new AppError('INVALID_CREDENTIAL','Enter a valid Telegram bot token');
  if(!this.options.telegramSetup)throw new AppError('CREDENTIAL_SETUP_UNAVAILABLE','Telegram credential setup is unavailable',503);
  let verified:{accountId:string;credentialRef:string};
  try{verified=await this.options.telegramSetup(resource,parsed.data.token);}catch{throw new AppError('CREDENTIAL_SETUP_FAILED','Telegram credential could not be verified or saved',503);}
  return this.options.store.updateResource(p,id,{config:{...resource.config,accountId:verified.accountId,credentialRef:verified.credentialRef}},resource.revision);
 }
 private async resource(p:Principal,id:string){if(!p.admin)throw new AppError('FORBIDDEN','Administrator grant required',403);const resource=await this.options.store.getResource(p,id);if(resource.ownerId!==p.ownerId)throw new AppError('FORBIDDEN','Connection is not available to this owner',403);if(resource.kind!=='social'||resource.config.connectionId!==undefined)throw new AppError('INVALID_CONNECTION','A social account connection is required');return resource;}
 async status(p:Principal,id:string){const resource=await this.resource(p,id);return this.options.manager.status().find(s=>s.connectionId===id)??{connectionId:id,platform:resource.config.platform==='telegram'?'telegram' as const:'wechat' as const,state:'disabled' as const,capabilities:[]};}
 async reconnect(p:Principal,id:string){const resource=await this.resource(p,id);return this.options.manager.configure(channelConfigFromResource(resource));}
 async begin(p:Principal,id:string){
  const resource=await this.resource(p,id);if(resource.config.platform!=='wechat')throw new AppError('INVALID_CONNECTION','QR login is available for WeChat only');if(resource.enabled)throw new AppError('CONNECTION_ENABLED','Disable the connection before pairing an account',409);
  this.prune();for(const[key,old]of this.#logins)if(old.owner===p.ownerId&&old.connection===id){old.login.cancel();this.#logins.delete(key);}
  if(this.#logins.size>=20)throw new AppError('PAIRING_BUSY','Too many active pairing sessions',429);
  const login=this.options.qrFactory(resource);const loginId=randomUUID();
  const stored={owner:p.ownerId,subject:p.subjectId,connection:id,created:Date.now(),login,revision:resource.revision};this.#logins.set(loginId,stored);
  try{const result=await login.begin();this.prune();if(this.#logins.get(loginId)!==stored)throw new AppError('PAIRING_CANCELLED','Pairing session was cancelled',409);return {...result,loginId};}
  catch(error){if(this.#logins.get(loginId)===stored){this.#logins.delete(loginId);login.cancel();}throw error;}
 }
 async cancel(p:Principal,id:string,loginId:string){
  await this.resource(p,id);this.prune();const stored=this.#logins.get(loginId);
  if(!stored)return {ok:true as const};
  if(stored.owner!==p.ownerId||stored.subject!==p.subjectId||stored.connection!==id)throw new AppError('FORBIDDEN','Pairing session is not available to this caller',403);
  stored.login.cancel();this.#logins.delete(loginId);return {ok:true as const};
 }
 async poll(p:Principal,id:string,loginId:string,code?:string){
  await this.resource(p,id);this.prune();const stored=this.#logins.get(loginId);
  if(!stored||stored.owner!==p.ownerId||stored.subject!==p.subjectId||stored.connection!==id)throw new AppError('FORBIDDEN','Pairing session is not available to this caller',403);
  if(stored.finalized)return {...stored.finalized,loginId};
  if(stored.pending)return {...await stored.pending,loginId};
  const pending=(async()=>{
   const result=await stored.login.poll(code);
   if(this.#logins.get(loginId)!==stored)throw new AppError('PAIRING_CANCELLED','Pairing session was cancelled',409);
   if(result.status==='confirmed'){
    const resource=await this.resource(p,id);
    if(this.#logins.get(loginId)!==stored)throw new AppError('PAIRING_CANCELLED','Pairing session was cancelled',409);
    await this.options.store.updateResource(p,id,{config:{...resource.config,accountId:result.accountId,baseUrl:result.baseUrl,...(result.credentialRef?{credentialRef:result.credentialRef}:{})}},stored.revision);
    stored.finalized={...result};
   }
   return result;
  })();
  stored.pending=pending;
  try{return {...await pending,loginId};}finally{stored.pending=undefined;}
 }
 private prune(){for(const[key,value]of this.#logins)if(Date.now()-value.created>5*60_000){value.login.cancel();this.#logins.delete(key);}}
 async stop(){for(const value of this.#logins.values())value.login.cancel();this.#logins.clear();}
}
