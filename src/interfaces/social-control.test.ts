import test from 'node:test';import assert from 'node:assert/strict';
import type {Principal,Resource,ResourcePatch} from '../contracts/index.js';
import {AppError,type Store} from '../domain/ports.js';
import {SocialControl} from './social-control.js';
import {WeixinQrLogin} from '../channels/weixin-qr.js';
import {PostgresChannelSecrets} from '../infrastructure/channel-state/index.js';
import type {Pool} from 'pg';

const admin:Principal={ownerId:'o',subjectId:'admin',admin:true,projectIds:[]};
const time='2026-10-14T00:00:00.000Z';
const connection:Resource={id:'c',ownerId:'o',kind:'social',name:'WeChat',enabled:false,config:{platform:'wechat',credentialRef:'WECHAT_ACCOUNT',appId:'bot',clientVersion:'2.4.10'},capabilities:[],revision:1,createdAt:time,updatedAt:time};
const manager={status(){return[];},async remove(){},async configure(){return{connectionId:'c',platform:'wechat' as const,state:'disabled' as const,capabilities:[]};}};
type ControlStore=Pick<Store,'getResource'|'updateResource'>;

test('Telegram credentials use the verified setup boundary, save only safe account fields and remain disabled',async()=>{
 let current:Resource={...structuredClone(connection),config:{platform:'telegram',credentialRef:'SHARED_LEGACY_REF',outboundEnabled:false}};let setups=0;
 const control=new SocialControl({store:{async getResource(p,id){if(p.ownerId!==current.ownerId||id!==current.id)throw new AppError('NOT_FOUND','Resource not found',404);return structuredClone(current);},async updateResource(_p,_id,patch,revision){assert.equal(revision,current.revision);current={...current,...patch,revision:revision+1};return structuredClone(current);}},manager,qrFactory:()=>qrLogin().login,telegramSetup:async(resource,token)=>{setups++;assert.equal(resource.id,'c');assert.equal(token,'12345:controlled_secret');return{accountId:'12345',credentialRef:'TG_UNIQUE_ROTATION'};}});
 try{
  for(const caller of [{...admin,admin:false},{...admin,ownerId:'other'}])await assert.rejects(control.credential(caller,'c','12345:controlled_secret'));
  await assert.rejects(control.credential(admin,'c','bad token'),e=>e instanceof AppError&&e.code==='INVALID_CREDENTIAL');assert.equal(setups,0);
  const saved=await control.credential(admin,'c',' 12345:controlled_secret ');assert.equal(saved.revision,2);assert.equal(saved.enabled,false);assert.deepEqual(saved.config,{platform:'telegram',credentialRef:'TG_UNIQUE_ROTATION',outboundEnabled:false,accountId:'12345'});assert.equal(JSON.stringify(saved).includes('controlled_secret'),false);assert.equal(setups,1);
  current.enabled=true;await assert.rejects(control.credential(admin,'c','12345:controlled_secret'),e=>e instanceof AppError&&e.code==='CONNECTION_ENABLED');assert.equal(setups,1);
  current.enabled=false;current.config.platform='wechat';await assert.rejects(control.credential(admin,'c','12345:controlled_secret'),e=>e instanceof AppError&&e.code==='INVALID_CONNECTION');assert.equal(setups,1);
 }finally{await control.stop();}
});

for(const failure of [new Error('upstream included 12345:controlled_secret'),new AppError('UPSTREAM','upstream included 12345:controlled_secret',503)])test(`Telegram setup ${failure.name} failures never patch configuration or expose a submitted credential`,async()=>{
 const telegram={...structuredClone(connection),config:{platform:'telegram',credentialRef:'TG_OLD',accountId:'12345'}};let updates=0;
 const control=new SocialControl({store:{async getResource(){return telegram;},async updateResource(){updates++;return telegram;}},manager,qrFactory:()=>qrLogin().login,telegramSetup:async()=>{throw failure;}});
 try{await assert.rejects(control.credential(admin,'c','12345:controlled_secret'),e=>e instanceof AppError&&e.code==='CREDENTIAL_SETUP_FAILED'&&!e.message.includes('controlled_secret'));assert.equal(updates,0);}finally{await control.stop();}
});

for(const interruptedBy of ['replacement','shutdown'] as const)test(`a pending QR begin cannot survive ${interruptedBy}`,async()=>{
 let release!:(value:{status:'wait';qrcodeUrl:string})=>void;let entered!:()=>void;let factories=0;let cancelled=0;
 const blocked=new Promise<{status:'wait';qrcodeUrl:string}>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
 const control=new SocialControl({store:{async getResource(){return structuredClone(connection);},async updateResource(){throw new Error('Unexpected update');}},manager,qrFactory:()=>++factories===1?{begin(){entered();return blocked;},async poll(){return{status:'wait'};},cancel(){cancelled++;}}:{async begin(){return{status:'wait',qrcodeUrl:'https://pair.test/new'};},async poll(){return{status:'wait'};},cancel(){}}});
 try{
  const pending=control.begin(admin,'c');const rejected=assert.rejects(pending,e=>e instanceof AppError&&e.code==='PAIRING_CANCELLED');await started;
  const replacement=interruptedBy==='replacement'?await control.begin(admin,'c'):undefined;if(interruptedBy==='shutdown')await control.stop();
  release({status:'wait',qrcodeUrl:'https://pair.test/stale'});await rejected;assert.equal(cancelled,1);
  if(replacement)assert.equal((await control.poll(admin,'c',replacement.loginId)).status,'wait');
 }finally{release?.({status:'wait',qrcodeUrl:'https://pair.test/stale'});await control.stop();}
});

test('QR cancellation is caller scoped, idempotent and prevents late confirmation from updating resources',async()=>{
 let release!:(result:{status:'confirmed';accountId:string;baseUrl:string})=>void;let updates=0;let cancels=0;
 const result=new Promise<{status:'confirmed';accountId:string;baseUrl:string}>(resolve=>{release=resolve;});
 const control=new SocialControl({store:{async getResource(){return connection;},async updateResource(){updates++;return connection;}},manager,qrFactory:()=>({async begin(){return{status:'wait',qrcodeUrl:'https://pair.test'};},poll:()=>result,cancel(){cancels++;}})});
 try{
  const started=await control.begin(admin,'c');const pending=control.poll(admin,'c',started.loginId);
  await assert.rejects(control.cancel({...admin,subjectId:'other'},'c',started.loginId),e=>e instanceof AppError&&e.code==='FORBIDDEN');
  await control.cancel(admin,'c',started.loginId);await control.cancel(admin,'c',started.loginId);release({status:'confirmed',accountId:'a',baseUrl:'https://ilinkai.weixin.qq.com'});
  await assert.rejects(pending,e=>e instanceof AppError&&e.code==='PAIRING_CANCELLED');assert.equal(updates,0);assert.equal(cancels,1);
 }finally{await control.stop();}
});

test('generic channel credentials are encrypted, override legacy lookup, and reject invalid references',async()=>{
 const rows=new Map<string,string>();const reads:string[]=[];
 const pool={async query(sql:string,values?:unknown[]){if(sql.includes('INSERT INTO')){rows.set(String(values![0]),String(values![1]));return{rows:[]};}if(sql.includes('SELECT value')){const key=String(values![0]);reads.push(key);return{rows:rows.has(key)?[{value:rows.get(key)}]:[]};}return{rows:[]};}} as unknown as Pool;
 const secrets=new PostgresChannelSecrets(pool,{key:Buffer.alloc(32,7),environment:{TG_REF:'environment-value'}});
 await secrets.saveWeixinAccount('TG_REF',{accountId:'legacy',token:'legacy-value',baseUrl:'https://ilinkai.weixin.qq.com'});assert.equal(await secrets.resolve('TG_REF'),'legacy-value');
 await secrets.saveCredential('TG_REF','12345:controlled_secret');reads.length=0;assert.equal(await secrets.resolve('TG_REF'),'12345:controlled_secret');assert.deepEqual(reads,['credential:TG_REF']);assert.equal([...rows.values()].some(value=>value.includes('controlled_secret')),false);
 for(const ref of ['bad-ref','../../secret',''])for(const action of [()=>secrets.saveCredential(ref,'value'),()=>secrets.resolve(ref),()=>secrets.loadWeixinAccount(ref)])await assert.rejects(action(),e=>e instanceof AppError&&e.code==='INVALID_SECRET_REFERENCE');
 rows.set('credential:TG_REF','corrupt.encrypted.value');reads.length=0;await assert.rejects(secrets.resolve('TG_REF'),e=>e instanceof AppError&&e.code==='SECRET_UNAVAILABLE');assert.deepEqual(reads,['credential:TG_REF']);
});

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

test('successful QR finalization publishes a fresh staged reference; cancellation leaves active credentials untouched',async()=>{
 let current=structuredClone(connection);const writes=new Map([['WECHAT_ACCOUNT','existing-account']]);let release!:(value:import('../channels/weixin-qr.js').WeixinQrResult)=>void;
 const held=new Promise<import('../channels/weixin-qr.js').WeixinQrResult>(r=>{release=r;});
 const control=new SocialControl({store:{async getResource(){return structuredClone(current);},async updateResource(_p,_id,patch,revision){assert.equal(revision,current.revision);current={...current,...patch,revision:revision+1};return structuredClone(current);}},manager,qrFactory:()=>({async begin(){return{status:'wait',qrcodeUrl:'https://pair.test'};},async poll(){writes.set('WX_FRESH_REFERENCE','new-account');return held;},cancel(){}})});
 const first=await control.begin(admin,'c');const pending=control.poll(admin,'c',first.loginId);await Promise.resolve();await control.cancel(admin,'c',first.loginId);release({status:'confirmed',accountId:'new',baseUrl:'https://ilinkai.weixin.qq.com',credentialRef:'WX_FRESH_REFERENCE'});await assert.rejects(pending);assert.equal(current.config.credentialRef,'WECHAT_ACCOUNT');assert.equal(writes.get('WECHAT_ACCOUNT'),'existing-account');await control.stop();
 const next=new SocialControl({store:{async getResource(){return current;},async updateResource(_p,_id,patch){current={...current,...patch};return current;}},manager,qrFactory:()=>({async begin(){return{status:'wait'};},async poll(){return{status:'confirmed',accountId:'new',baseUrl:'https://ilinkai.weixin.qq.com',credentialRef:'WX_FRESH_REFERENCE'};},cancel(){}})});const started=await next.begin(admin,'c');await next.poll(admin,'c',started.loginId);assert.equal(current.config.credentialRef,'WX_FRESH_REFERENCE');await next.stop();
});

test('unconfigured Telegram status keeps the platform of its connection',async()=>{
 const telegram={...connection,config:{platform:'telegram',credentialRef:'TELEGRAM_BOT_TOKEN'}};
 const control=new SocialControl({store:{async getResource(){return telegram;},async updateResource(){return telegram;}},manager,qrFactory:()=>qrLogin().login});
 assert.equal((await control.status(admin,telegram.id)).platform,'telegram');await control.stop();
});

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

test('Telegram credential setup requires an owner admin and a disabled Telegram connection',async()=>{
 let current:Resource={...connection,config:{platform:'telegram',credentialRef:'OLD_REFERENCE'}};let calls=0;
 const store:ControlStore={async getResource(p){if(p.ownerId!==current.ownerId)throw new AppError('NOT_FOUND','Resource not found',404);return structuredClone(current);},async updateResource(){throw new Error('Unexpected update');}};
 const control=new SocialControl({store,manager,qrFactory:()=>qrLogin().login,telegramSetup:async()=>{calls++;throw new Error('Unexpected setup');}});
 try{
  await assert.rejects(control.credential({...admin,admin:false},'c','private-token'),e=>e instanceof AppError&&e.code==='FORBIDDEN');
  await assert.rejects(control.credential({...admin,ownerId:'other'},'c','private-token'),e=>e instanceof AppError&&e.code==='NOT_FOUND');
  current={...current,enabled:true};
  await assert.rejects(control.credential(admin,'c','private-token'),e=>e instanceof AppError&&e.code==='CONNECTION_ENABLED');
  current=structuredClone(connection);
  await assert.rejects(control.credential(admin,'c','private-token'),e=>e instanceof AppError&&e.code==='INVALID_CONNECTION');
  assert.equal(calls,0);
 }finally{await control.stop();}
});

test('Telegram setup stores only the verified account reference with a CAS and keeps intake disabled',async()=>withCasStore(async(store,resource)=>{
 const telegram=await store.updateResource(admin,resource.id,{config:{platform:'telegram',credentialRef:'SHARED_LEGACY_REFERENCE',intake:'polling',outboundEnabled:false}},resource.revision);let calls=0;
 const control=new SocialControl({store,manager,qrFactory:()=>qrLogin().login,telegramSetup:async(value,token)=>{calls++;assert.deepEqual(value,telegram);assert.equal(token,'12345:controlled_private_token');return{accountId:'123',credentialRef:'TG_CONNECTION_REFERENCE'};}});
 try{
  const saved=await control.credential(admin,resource.id,'12345:controlled_private_token');assert.equal(calls,1);
  assert.deepEqual(saved.config,{...telegram.config,accountId:'123',credentialRef:'TG_CONNECTION_REFERENCE'});assert.equal(saved.revision,telegram.revision+1);assert.equal(saved.enabled,false);
  assert.equal(JSON.stringify(saved).includes('12345:controlled_private_token'),false);assert.deepEqual(await store.getResource(admin,resource.id),saved);
 }finally{await control.stop();}
}));

for(const edit of ['enable','rename'] as const)test(`Telegram credential setup cannot overwrite a concurrent ${edit}`,async()=>withCasStore(async(store,resource)=>{
 const telegram=await store.updateResource(admin,resource.id,{config:{platform:'telegram',credentialRef:'OLD_REFERENCE'}},resource.revision);
 let release!:()=>void;let entered!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
 const control=new SocialControl({store,manager,qrFactory:()=>qrLogin().login,telegramSetup:async()=>{entered();await blocked;return{accountId:'12345',credentialRef:'TG_NEW_REFERENCE'};}});
 try{
  const pending=control.credential(admin,resource.id,'12345:controlled_secret');const rejected=assert.rejects(pending,e=>e instanceof AppError&&e.code==='REVISION_CONFLICT');await started;
  const changed=await store.updateResource(admin,resource.id,edit==='enable'?{enabled:true}:{name:'Concurrent edit'},telegram.revision);release();await rejected;
  assert.deepEqual(await store.getResource(admin,resource.id),changed);
 }finally{release?.();await control.stop();}
}));

test('concurrent Telegram credential setups commit one authoritative account reference',async()=>withCasStore(async(store,resource)=>{
 const telegram=await store.updateResource(admin,resource.id,{config:{platform:'telegram',credentialRef:'OLD_REFERENCE'}},resource.revision);
 let release!:()=>void;let entered!:()=>void;let setups=0;const blocked=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
 const control=new SocialControl({store,manager,qrFactory:()=>qrLogin().login,telegramSetup:async(_resource,token)=>{if(++setups===2)entered();await blocked;return{accountId:token.split(':')[0]!,credentialRef:`TG_${token.split(':')[0]}`};}});
 try{
  const outcomes=Promise.allSettled([control.credential(admin,resource.id,'12345:controlled_one'),control.credential(admin,resource.id,'67890:controlled_two')]);await started;release();const results=await outcomes;
  const successes=results.filter(result=>result.status==='fulfilled');const failures=results.filter(result=>result.status==='rejected');assert.equal(successes.length,1);assert.equal(failures.length,1);
  assert.ok(failures[0]!.reason instanceof AppError);assert.equal(failures[0]!.reason.code,'REVISION_CONFLICT');
  const saved=await store.getResource(admin,resource.id);assert.deepEqual(saved,successes[0]!.value);assert.equal(saved.revision,telegram.revision+1);assert.equal(saved.enabled,false);assert.equal(saved.config.credentialRef,`TG_${saved.config.accountId}`);
 }finally{release?.();await control.stop();}
}));

test('failed Telegram verification never changes connection configuration or exposes the submitted token',async()=>withCasStore(async(store,resource)=>{
 const telegram=await store.updateResource(admin,resource.id,{config:{platform:'telegram',credentialRef:'LEGACY_REFERENCE'}},resource.revision);
 const control=new SocialControl({store,manager,qrFactory:()=>qrLogin().login,telegramSetup:async()=>{throw new Error('upstream error with 12345:controlled_private_token');}});
 try{await assert.rejects(control.credential(admin,resource.id,'12345:controlled_private_token'),e=>e instanceof AppError&&!e.message.includes('12345:controlled_private_token'));assert.deepEqual(await store.getResource(admin,resource.id),telegram);}finally{await control.stop();}
}));

test('cancelling a QR session is scoped and ignores late confirmation without a resource update',async()=>{
 let complete!:(value:{status:'confirmed';accountId:string;baseUrl:string})=>void;let cancelled=0;let updates=0;
 const pending=new Promise<{status:'confirmed';accountId:string;baseUrl:string}>(resolve=>{complete=resolve;});
 const control=new SocialControl({store:{async getResource(){return structuredClone(connection);},async updateResource(){updates++;return connection;}},manager,qrFactory:()=>({async begin(){return{status:'wait',qrcodeUrl:'https://pair.test'};},poll:()=>pending,cancel(){cancelled++;}})});
 try{
  const started=await control.begin(admin,'c');
  for(const p of [{...admin,admin:false},{...admin,ownerId:'other'},{...admin,subjectId:'other'}])await assert.rejects(control.cancel(p,'c',started.loginId),e=>e instanceof AppError&&e.code==='FORBIDDEN');
  const poll=control.poll(admin,'c',started.loginId);await Promise.resolve();
  await control.cancel(admin,'c',started.loginId);assert.equal(cancelled,1);
  complete({status:'confirmed',accountId:'bot-id',baseUrl:'https://ilinkai.weixin.qq.com'});
  await assert.rejects(poll,e=>e instanceof AppError&&e.code==='PAIRING_CANCELLED');assert.equal(updates,0);
  await assert.rejects(control.poll(admin,'c',started.loginId),e=>e instanceof AppError&&e.code==='FORBIDDEN');
 }finally{await control.stop();}
});

test('generic credentials are encrypted and take precedence over legacy account/environment values',async()=>{
 const {PostgresChannelSecrets}=await import('../infrastructure/channel-state/index.js');
 const rows=new Map<string,string>();const pool={async query(sql:string,values?:string[]){if(sql.startsWith('INSERT')){rows.set(values![0]!,values![1]!);return{rows:[]};}if(sql.startsWith('SELECT value'))return{rows:rows.has(values![0]!)?[{value:rows.get(values![0]!)}]:[]};return{rows:[]};}};
 const secrets=new PostgresChannelSecrets(pool as unknown as import('pg').Pool,{key:Buffer.alloc(32,3),environment:{BOT_TOKEN:'environment-token'}});
 assert.equal(await secrets.resolve('BOT_TOKEN'),'environment-token');
 await secrets.saveWeixinAccount('BOT_TOKEN',{accountId:'legacy',token:'legacy-token',baseUrl:'https://ilinkai.weixin.qq.com'});assert.equal(await secrets.resolve('BOT_TOKEN'),'legacy-token');
 await secrets.saveCredential('BOT_TOKEN','stored-private-token');assert.equal(await secrets.resolve('BOT_TOKEN'),'stored-private-token');assert.equal([...rows.values()].some(value=>value.includes('stored-private-token')),false);
 await assert.rejects(secrets.saveCredential('invalid-reference','private-token'),e=>e instanceof AppError&&e.code==='INVALID_SECRET_REFERENCE');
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
