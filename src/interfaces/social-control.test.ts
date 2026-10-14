import test from 'node:test';import assert from 'node:assert/strict';
import type {Principal,Resource,ResourcePatch} from '../contracts/index.js';
import {AppError,type Store} from '../domain/ports.js';
import {SocialControl} from './social-control.js';
import {WeixinQrLogin} from '../channels/weixin-qr.js';

const admin:Principal={ownerId:'o',subjectId:'admin',admin:true,projectIds:[]};
const time='2026-10-14T00:00:00.000Z';
const connection:Resource={id:'c',ownerId:'o',kind:'social',name:'WeChat',enabled:false,config:{platform:'wechat',credentialRef:'WECHAT_ACCOUNT',appId:'bot',clientVersion:'2.4.10'},capabilities:[],revision:1,createdAt:time,updatedAt:time};
const manager={status(){return[];},async remove(){},async configure(){return{connectionId:'c',platform:'wechat' as const,state:'disabled' as const,capabilities:[]};}};
type ControlStore=Pick<Store,'getResource'|'updateResource'>;

// Use the same cases with the production PostgreSQL store when an isolated test
// database is supplied; ordinary unit runs use an atomic in-memory port.
async function withCasStore(action:(store:ControlStore,resource:Resource)=>Promise<void>){
 const url=process.env.ANYWHERE_TEST_DATABASE_URL;
 if(url){
  const parsed=new URL(url);assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname));assert.match(parsed.pathname,/test/);
  const {Pool}=await import('pg');const {randomUUID}=await import('node:crypto');
  const {PostgresStore,migrate}=await import('../infrastructure/postgres/store.js');
  const pool=new Pool({connectionString:url});const schema=`qr_test_${randomUUID().replaceAll('-','')}`;
  try{await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});const resource=await store.createResource(admin,{kind:connection.kind,name:connection.name,enabled:connection.enabled,config:connection.config,capabilities:[]});await action(store,resource);}
  finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
  return;
 }
 let current=structuredClone(connection);
 const store:ControlStore={
  async getResource(p,id){if(p.ownerId!==current.ownerId||id!==current.id)throw new AppError('NOT_FOUND','Resource not found',404);return structuredClone(current);},
  async updateResource(p,id,patch:ResourcePatch,revision){
   if(!p.admin)throw new AppError('FORBIDDEN','Administrator grant required',403);
   if(p.ownerId!==current.ownerId||id!==current.id)throw new AppError('NOT_FOUND','Resource not found',404);
   if(revision!==current.revision)throw new AppError('REVISION_CONFLICT','Resource revision has changed',409);
   current={...current,...structuredClone(patch),revision:current.revision+1};return structuredClone(current);
  },
 };
 await action(store,structuredClone(current));
}
function qrLogin(){
 let requests=0;let saves=0;
 const login=new WeixinQrLogin({credentialRef:'WECHAT_ACCOUNT',appId:'bot',clientVersion:'2.4.10'}, {
  async resolve(){return null;},async loadPeerToken(){return null;},async savePeerToken(){},
  async saveWeixinAccount(ref,account){assert.equal(ref,'WECHAT_ACCOUNT');assert.equal(account.token,'controlled-account-token');saves++;},
 },{fetch:async input=>{
  requests++;
  const url=new URL(String(input));
  const response=url.pathname.endsWith('/get_bot_qrcode')?{qrcode:'controlled-nonce',qrcode_img_content:'https://example.test/pair'}:{status:'confirmed',bot_token:'controlled-account-token',ilink_bot_id:'bot-id',baseurl:'https://ilinkai.weixin.qq.com',ilink_user_id:'scanner-id'};
  return new Response(JSON.stringify(response),{status:200,headers:{'content-type':'application/json'}});
 }});
 return{login,counts:()=>({requests,saves})};
}

test('confirmed QR polls return the finalized result without a second CAS resource update',async()=>withCasStore(async(store,resource)=>{
 const qr=qrLogin();const control=new SocialControl({store,manager,qrFactory:()=>qr.login});
 try{
  const started=await control.begin(admin,resource.id);
  const first=await control.poll(admin,resource.id,started.loginId);
  assert.deepEqual(first,{status:'confirmed',credentialRef:'WECHAT_ACCOUNT',accountId:'bot-id',baseUrl:'https://ilinkai.weixin.qq.com',scannerId:'scanner-id',loginId:started.loginId});
  const saved=await store.getResource(admin,resource.id);assert.equal(saved.revision,2);assert.equal(saved.config.accountId,'bot-id');assert.equal(saved.enabled,false);
  const edited=await store.updateResource(admin,resource.id,{name:'Renamed after pairing'},saved.revision);
  assert.deepEqual(await control.poll(admin,resource.id,started.loginId),first);
  assert.deepEqual(await store.getResource(admin,resource.id),edited);
  assert.deepEqual(qr.counts(),{requests:2,saves:1});
  for(const caller of [{...admin,admin:false},{...admin,subjectId:'another-admin'},{...admin,ownerId:'another-owner'}])await assert.rejects(control.poll(caller,resource.id,started.loginId));
  assert.equal(JSON.stringify(first).includes('controlled-account-token'),false);
 }finally{await control.stop();}
}));

test('overlapping confirmed QR polls finalize the resource once',async()=>withCasStore(async(store,resource)=>{
 const qr=qrLogin();let notifyUpdate!:()=>void;let notifySecondLookup!:()=>void;let release!:()=>void;let updates=0;
 const entered=new Promise<void>(resolve=>{notifyUpdate=resolve;});const released=new Promise<void>(resolve=>{release=resolve;});
 const secondLookup=new Promise<void>(resolve=>{notifySecondLookup=resolve;});
 const heldStore:ControlStore={async getResource(p,id){const value=await store.getResource(p,id);if(updates>0)notifySecondLookup();return value;},async updateResource(p,id,patch,revision){updates++;notifyUpdate();await released;return store.updateResource(p,id,patch,revision);}};
 const control=new SocialControl({store:heldStore,manager,qrFactory:()=>qr.login});
 try{
  const started=await control.begin(admin,resource.id);
  const first=control.poll(admin,resource.id,started.loginId);
  await entered;
  const second=control.poll(admin,resource.id,started.loginId);
  await secondLookup;
  release();
  const outcomes=await Promise.allSettled([first,second]);
  assert.equal(outcomes[0]?.status,'fulfilled');assert.equal(outcomes[1]?.status,'fulfilled');
  if(outcomes[0]?.status==='fulfilled'&&outcomes[1]?.status==='fulfilled')assert.deepEqual(outcomes[0].value,outcomes[1].value);
  assert.equal(updates,1);assert.equal((await store.getResource(admin,resource.id)).revision,2);
  assert.deepEqual(qr.counts(),{requests:2,saves:1});
 }finally{release();await control.stop();}
}));

test('QR resource update failures remain failures on repeated confirmation polls',async()=>withCasStore(async(store,resource)=>{
 const qr=qrLogin();const control=new SocialControl({store,manager,qrFactory:()=>qr.login});
 try{
  const started=await control.begin(admin,resource.id);
  const edited=await store.updateResource(admin,resource.id,{name:'Edited during pairing'},resource.revision);
  for(let attempt=0;attempt<2;attempt++)await assert.rejects(control.poll(admin,resource.id,started.loginId),e=>e instanceof AppError&&e.code==='REVISION_CONFLICT');
  assert.deepEqual(await store.getResource(admin,resource.id),edited);
  assert.deepEqual(qr.counts(),{requests:2,saves:1});
 }finally{await control.stop();}
}));

test('finalized QR sessions still require the same connection and expire after five minutes',async t=>{
 const qr=qrLogin();let resource=structuredClone(connection);
 const store:ControlStore={async getResource(_p,id){return{...structuredClone(resource),id};},async updateResource(_p,_id,patch,revision){assert.equal(revision,resource.revision);resource={...resource,...patch,revision:revision+1};return structuredClone(resource);}};
 t.mock.timers.enable({apis:['Date'],now:new Date(time)});
 const control=new SocialControl({store,manager,qrFactory:()=>qr.login});
 try{
  const started=await control.begin(admin,resource.id);
  await control.poll(admin,resource.id,started.loginId);
  await assert.rejects(control.poll(admin,'another-connection',started.loginId),e=>e instanceof AppError&&e.code==='FORBIDDEN');
  t.mock.timers.tick(5*60_000+1);
  await assert.rejects(control.poll(admin,resource.id,started.loginId),e=>e instanceof AppError&&e.code==='FORBIDDEN');
  assert.equal(resource.revision,2);assert.deepEqual(qr.counts(),{requests:2,saves:1});
 }finally{await control.stop();}
});

test('social control requires owner admin, keeps QR sessions scoped and exposes no account tokens',async()=>{
 const {SocialControl}=await import('./social-control.js');
 const admin:Principal={ownerId:'o',subjectId:'admin',admin:true,projectIds:[]};const time='2026-10-14T00:00:00.000Z';
 const resource:Resource={id:'c',ownerId:'o',kind:'social',name:'WeChat',enabled:false,config:{platform:'wechat',credentialRef:'WECHAT_ACCOUNT',appId:'bot',clientVersion:'2.4.10'},capabilities:[],revision:1,createdAt:time,updatedAt:time};
 let saved=false;let cancelled=false;let patched=false;
 const store={async getResource(p:Principal){if(p.ownerId!=='o')throw new Error('not found');return resource;},async updateResource(_p:Principal,_id:string,patch:unknown,revision:number){assert.equal(revision,1);assert.ok(patch);patched=true;return resource;}};
 const manager={status(){return[];},async reconcile(){return[];},async remove(){},async configure(){return{connectionId:'c',platform:'wechat' as const,state:'disabled' as const,capabilities:[]};}};
 const factory=()=>({async begin(){return{status:'wait' as const,qrcodeUrl:'https://example.test/pair'};},async poll(){saved=true;return{status:'confirmed' as const,credentialRef:'WECHAT_ACCOUNT',accountId:'bot-id',baseUrl:'https://ilinkai.weixin.qq.com'};},cancel(){cancelled=true;}});
 const control=new SocialControl({store,manager,qrFactory:factory});
 await assert.rejects(control.begin({...admin,admin:false},'c'),e=>e instanceof Error&&'status'in e&&e.status===403);
 const result=await control.begin(admin,'c');assert.equal(result.status,'wait');assert.ok(result.loginId);
 await assert.rejects(control.poll({...admin,subjectId:'different-admin'},'c',result.loginId),e=>e instanceof Error&&'status'in e&&e.status===403);
 const paired=await control.poll(admin,'c',result.loginId);assert.equal(paired.status,'confirmed');assert.equal(saved,true);assert.equal(patched,true);assert.equal('token'in paired,false);
 await control.stop();assert.equal(cancelled,true);
});
