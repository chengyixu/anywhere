import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { AnywhereService } from './service.js';
import { SearchResultSchema, type ContextItem, type Principal, type Run, type SearchHit, type SearchQuery } from '../contracts/index.js';
import { AppError, type AgentTools, type Embeddings, type Store } from '../domain/ports.js';

const principal:Principal={ownerId:'owner',subjectId:'phone',admin:false};
const query:SearchQuery={query:'review color',limit:12,mode:'hybrid'};
const timestamp='2026-10-17T00:00:00.000Z';
const hit=(id:string,method:string,sequence=1):SearchHit=>({
  item:{id,ownerId:'owner',threadId:'thread',sourceId:'source',nativeSessionId:'session',archiveId:`archive-${id}`,role:'user',text:`Retained ${id} evidence`,occurredAt:timestamp,sequence,cut:false,metadata:{}},
  score:100,methods:[method],
});
const lexicalHit=hit('lexical','lexical');
const semanticHit=hit('semantic','semantic');
const timeout=()=>Object.assign(new Error('canceling statement; private-storage-detail'),{code:'57014'});
const providerFailure=()=>new AppError('EMBEDDING_FAILED','private-provider-detail',502);
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};}
function fixture(overrides:Partial<Pick<Store,'searchLexical'|'searchVector'>>={},embed:Embeddings['embed']|null=async()=>[[1,0]]){
  const calls={lexical:[] as Parameters<Store['searchLexical']>[],vector:[] as Parameters<Store['searchVector']>[],embed:[] as Parameters<Embeddings['embed']>[]};
  const store={
    searchLexical(...args:Parameters<Store['searchLexical']>){calls.lexical.push(args);return overrides.searchLexical?overrides.searchLexical(...args):Promise.resolve([lexicalHit]);},
    searchVector(...args:Parameters<Store['searchVector']>){calls.vector.push(args);return overrides.searchVector?overrides.searchVector(...args):Promise.resolve([semanticHit]);},
  } satisfies Pick<Store,'searchLexical'|'searchVector'>;
  const embeddings:Embeddings|undefined=embed?{model:'configured-model',async embed(...args){calls.embed.push(args);return embed(...args);}}:undefined;
  return {store,embeddings,calls,service:new AnywhereService({store:store as Store,embeddings})};
}
const unavailable=(error:unknown)=>{
  assert.ok(error instanceof AppError);
  assert.equal(error.code,'SEARCH_UNAVAILABLE');assert.equal(error.status,503);
  assert.match(error.message,/retrieval.*unavailable/i);
  assert.doesNotMatch(error.message,/private-|57014|canceling statement/);
  return true;
};

test('hybrid starts semantic retrieval while lexical retrieval is still pending',async()=>{
  const lexical=deferred<SearchHit[]>();
  const {service,calls}=fixture({searchLexical:()=>lexical.promise});
  const pending=service.search(principal,query);
  try{
    await setImmediate();
    assert.equal(calls.lexical.length,1);
    assert.equal(calls.embed.length,1,'embeddings must start before lexical settles');
    assert.equal(calls.vector.length,1,'vector retrieval must not wait for lexical');
  }finally{lexical.resolve([lexicalHit]);}
  const result=await pending;
  assert.deepEqual(result.hits.map(value=>value.item.id),['lexical','semantic']);
  assert.equal(result.semantic,'ready');assert.equal(result.notice,undefined);
});

test('hybrid starts lexical retrieval while query embeddings are still pending',async()=>{
  const vectors=deferred<number[][]>();
  const {service,calls}=fixture({},()=>vectors.promise);
  const pending=service.search(principal,query);
  try{await setImmediate();assert.equal(calls.lexical.length,1);assert.equal(calls.embed.length,1);assert.equal(calls.vector.length,0);}
  finally{vectors.resolve([[1,0]]);}
  assert.equal((await pending).hits.length,2);
});

test('a lexical SQL timeout returns semantic evidence with a safe lexical notice',async()=>{
  const {service,calls}=fixture({searchLexical:async()=>{throw timeout();}});
  const result=await service.search(principal,query);
  assert.deepEqual(result.hits,[{...semanticHit,score:1/61}]);
  assert.equal(result.semantic,'ready');assert.match(result.notice??'',/lexical.*unavailable.*semantic only/i);
  assert.doesNotMatch(JSON.stringify(result),/private-|57014|canceling statement/);
  assert.deepEqual(result,SearchResultSchema.parse(result));
  assert.equal(calls.lexical.length,1);assert.equal(calls.embed.length,1);assert.equal(calls.vector.length,1);
});

test('a synchronous lexical boundary failure still allows semantic retrieval',async()=>{
  const {service}=fixture({searchLexical:()=>{throw timeout();}});
  const result=await service.search(principal,query);
  assert.equal(result.hits[0]?.item.id,'semantic');assert.equal(result.semantic,'ready');
  assert.match(result.notice??'',/lexical.*unavailable/i);
});

for(const failure of ['embedding','vector','missing-vector','unconfigured'] as const)test(`hybrid retains lexical evidence when semantic retrieval is ${failure}`,async()=>{
  const {service,calls}=fixture(
    failure==='vector'?{searchVector:async()=>{throw providerFailure();}}:{},
    failure==='unconfigured'?null:failure==='embedding'?async()=>{throw providerFailure();}:failure==='missing-vector'?async()=>[]:async()=>[[1,0]],
  );
  const result=await service.search(principal,query);
  assert.deepEqual(result.hits,[{...lexicalHit,score:1/61}]);assert.equal(result.semantic,'unavailable');
  assert.match(result.notice??'',/semantic.*(?:unavailable|not configured).*lexical only/i);
  assert.doesNotMatch(JSON.stringify(result),/private-provider-detail/);
  assert.deepEqual(result,SearchResultSchema.parse(result));
  assert.equal(calls.lexical.length,1);assert.equal(calls.embed.length,failure==='unconfigured'?0:1);
  assert.equal(calls.vector.length,failure==='vector'?1:0);
});

for(const failure of ['embedding','vector','unconfigured'] as const)test(`hybrid rejects total unavailability with semantic ${failure}`,async()=>{
  const {service,calls}=fixture({searchLexical:async()=>{throw timeout();},searchVector:async()=>{throw providerFailure();}},
    failure==='unconfigured'?null:failure==='embedding'?async()=>{throw providerFailure();}:async()=>[[1,0]]);
  await assert.rejects(service.search(principal,query),unavailable);
  assert.equal(calls.lexical.length,1);assert.equal(calls.embed.length,failure==='unconfigured'?0:1);
  assert.equal(calls.vector.length,failure==='vector'?1:0);
});

for(const mode of ['lexical','semantic','hybrid'] as const)test(`${mode} accepts successful empty retrieval`,async()=>{
  const {service}=fixture({searchLexical:async()=>[],searchVector:async()=>[]});
  assert.deepEqual(await service.search(principal,{...query,mode}),{hits:[],semantic:mode==='lexical'?'not_requested':'ready'});
});

for(const failed of ['lexical','semantic'] as const)test(`an empty successful branch remains valid when ${failed} is unavailable`,async()=>{
  const {service}=fixture({searchLexical:async()=>{if(failed==='lexical')throw timeout();return [];},searchVector:async()=>[]},
    failed==='semantic'?async()=>{throw providerFailure();}:async()=>[[1,0]]);
  const result=await service.search(principal,query);
  assert.deepEqual(result.hits,[]);assert.equal(result.semantic,failed==='semantic'?'unavailable':'ready');
  assert.match(result.notice??'',new RegExp(`${failed}.*unavailable`,'i'));
});

for(const branch of ['lexical','embedding','vector'] as const)test(`${branch} domain 4xx denials cannot become partial success`,async t=>{
  for(const status of [400,401,403,404,422,429])await t.test(`status ${status}`,async()=>{
    const denial=new AppError('DOMAIN_DENIAL','Input or grant denied',status);
    const fail=()=>{throw denial;};
    const {service}=fixture(branch==='lexical'?{searchLexical:fail}:branch==='vector'?{searchVector:fail}:{},branch==='embedding'?fail:async()=>[[1,0]]);
    await assert.rejects(service.search(principal,query),error=>error===denial);
  });
});

test('a domain denial takes precedence over another backend outage',async()=>{
  for(const denied of ['lexical','vector'] as const){
    const denial=new AppError('FORBIDDEN','Grant required',403);
    const {service}=fixture({searchLexical:async()=>{throw denied==='lexical'?denial:timeout();},searchVector:async()=>{throw denied==='vector'?denial:providerFailure();}});
    await assert.rejects(service.search(principal,query),error=>error===denial);
  }
});

test('lexical mode does not start semantic retrieval',async()=>{
  const {service,calls}=fixture({},async()=>{throw providerFailure();});
  assert.deepEqual(await service.search(principal,{...query,mode:'lexical'}),{hits:[{...lexicalHit,score:1/61}],semantic:'not_requested'});
  assert.deepEqual(calls.lexical,[[principal,'review color',12]]);assert.deepEqual(calls.embed,[]);assert.deepEqual(calls.vector,[]);
});

test('semantic mode does not start lexical retrieval and preserves the owner scope and configured model',async()=>{
  const {service,calls}=fixture({searchLexical:async()=>{throw timeout();}});
  assert.deepEqual(await service.search(principal,{...query,mode:'semantic'}),{hits:[{...semanticHit,score:1/61}],semantic:'ready'});
  assert.deepEqual(calls.lexical,[]);assert.deepEqual(calls.embed,[[['review color'],'query']]);
  assert.deepEqual(calls.vector,[[principal,[1,0],'configured-model',12]]);
});

for(const mode of ['lexical','semantic'] as const)test(`${mode} mode rejects when its only requested backend fails`,async()=>{
  const {service}=fixture({searchLexical:async()=>{throw timeout();},searchVector:async()=>{throw providerFailure();}});
  await assert.rejects(service.search(principal,{...query,mode}),unavailable);
});

test('semantic mode rejects when embeddings are unconfigured',async()=>{
  const {service,calls}=fixture({},null);
  await assert.rejects(service.search(principal,{...query,mode:'semantic'}),unavailable);
  assert.deepEqual(calls.lexical,[]);assert.deepEqual(calls.embed,[]);assert.deepEqual(calls.vector,[]);
});

test('hybrid retains reciprocal rank fusion, method deduplication, sequence ties and final limit',async()=>{
  const old=hit('old','lexical',1),newer=hit('newer','semantic',3),shared=hit('shared','lexical',2);
  const {service}=fixture({searchLexical:async()=>[old,shared],searchVector:async()=>[newer,{...shared,score:0.01,methods:['lexical','semantic']}]});
  const result=await service.search(principal,{...query,limit:3});
  assert.deepEqual(result,{hits:[{...shared,score:2/62,methods:['lexical','semantic']},{...newer,score:1/61},{...old,score:1/61}],semantic:'ready'});
  assert.deepEqual((await service.search(principal,{...query,limit:2})).hits.map(value=>value.item.id),['shared','newer']);
});

for(const mode of ['discuss','work'] as const)test(`${mode} dispatch receives semantic core memory and the lexical outage notice`,async()=>{
  const f=fixture({searchLexical:async()=>{throw timeout();}});
  const run:Run={id:'run',ownerId:'owner',threadId:'thread',input:'review color',requestId:'request',mode,state:'running',output:'',createdAt:timestamp,updatedAt:timestamp};
  let prepared:AgentTools['preparedMemory'];let finished:Run|undefined;
  const store={
    ...f.store,
    async ownerPrincipals(){return [{...principal,admin:true}]},async authenticate(){return principal;},
    async getRun(){return run;},async claimRun(){return run;},async authorizeRun(){return principal;},async recentContext(){return [];},
    async fetchContext(_p:Principal,id:string){return id===semanticHit.item.id?[semanticHit.item]:[];},
    async updateRun(_id:string,state:Run['state'],output:string,error?:string){finished={...run,state,output,...(error?{error}:{})};return finished;}
  } satisfies Pick<Store,'searchLexical'|'searchVector'|'getRun'|'claimRun'|'authorizeRun'|'authenticate'|'ownerPrincipals'|'recentContext'|'fetchContext'|'updateRun'>;
  const service=new AnywhereService({store:store as unknown as Store,magpieContext:{async search(){throw new Error('not authorized');},async read(){throw new Error('not authorized');}},magpieOwnerId:'another-owner',embeddings:f.embeddings,agent:{async run(_run,tools){prepared=tools.preparedMemory;assert.equal(tools.nativeSearch,undefined);return 'Answer from retained semantic evidence';}}});
  assert.equal(await service.tick(),true);
  assert.equal(finished?.state,'completed',JSON.stringify(finished));assert.equal(finished?.output,'Answer from retained semantic evidence');
  assert.deepEqual(prepared?.items,[semanticHit.item]);assert.match(prepared?.notice??'',/lexical.*unavailable.*semantic only/i);
  assert.doesNotMatch(prepared?.notice??'',/private-|57014/);
});

function dispatchFixture(options:{hits?:SearchHit[];recent?:ContextItem[];neighbors?:ContextItem[];inspect:(tools:AgentTools)=>Promise<void>|void;native?:boolean}){
  const run:Run={id:'run',ownerId:'owner',threadId:'thread',input:'What have I been working on?',requestId:'request',mode:'discuss',state:'running',output:'',createdAt:timestamp,updatedAt:timestamp};
  let finished:Run|undefined;const live=principal;
  const store={
    async searchLexical(){return options.hits??[];},async searchVector(){return [];},
    async getRun(){return run;},async claimRun(){return run;},async authorizeRun(){return live;},async authenticate(){return live;},async ownerPrincipals(){return [{...live,admin:true}];},
    async recentContext(){return (options.recent??[]).filter(item=>item.ownerId==='owner');},
    async fetchContext(_p:Principal,id:string){return [...(options.neighbors??[]),...(options.hits??[]).filter(hit=>hit.item.id===id).map(hit=>hit.item)];},
    async updateRun(_id:string,state:Run['state'],output:string,error?:string){finished={...run,state,output,...(error?{error}:{})};return finished;},
  } satisfies Pick<Store,'searchLexical'|'searchVector'|'getRun'|'claimRun'|'authorizeRun'|'authenticate'|'ownerPrincipals'|'recentContext'|'fetchContext'|'updateRun'>;
  const service=new AnywhereService({store:store as unknown as Store,magpieOwnerId:'owner',...(options.native?{magpieContext:{async search(){return {hits:[{agent:'codex',sessionId:'native-session',source:'gateway' as const,role:'user' as const,kind:'text',excerpt:'native original context'}],searched:2,total:2,cut:false,unread:false,notice:'Lexical only.'};},async read(_owner,input){return {agent:input.agent,sessionId:input.sessionId,parts:[{role:'user' as const,text:'native original context'}],cut:false,notice:'Exact identity.'};}}}:{}),agent:{async run(_run,tools){try{await options.inspect(tools);}catch(error){throw new AppError('TEST_FAILURE',error instanceof Error?error.message:String(error));}return 'Retained evidence answer';}}});
  return {service,async dispatch(){assert.equal(await service.tick(),true);assert.equal(finished?.state,'completed',finished?.error);}};
}

test('dispatch reserves distinct recent evidence despite four long old search hits',async()=>{
  const old=Array.from({length:4},(_,index)=>({...hit(`old-${index}`,'lexical',index+1),item:{...hit(`old-${index}`,'lexical',index+1).item,text:`Old evidence ${index} `.repeat(1000)}}));
  const fresh={...hit('fresh','recent',100).item,text:'FRESH_MARKER: the new Herdr recall repair is underway'};
  let memory:AgentTools['preparedMemory'];
  await dispatchFixture({hits:old,recent:[fresh],inspect:tools=>{memory=tools.preparedMemory;}}).dispatch();
  assert.ok(memory);
  assert.ok(memory.items.some(item=>item.text.includes('FRESH_MARKER')),'recent evidence must reach actual agent dispatch');
  assert.ok(memory.items.reduce((sum,item)=>sum+item.text.length,0)<=24000);
  assert.ok(memory.items.every(item=>item.text.length<=6000));
});

test('dispatch includes a ranked hit center before long neighboring evidence',async()=>{
  const center={...hit('center','lexical'),item:{...hit('center','lexical').item,text:'CENTER_MARKER: the matching retained answer'}};
  const neighbors=Array.from({length:4},(_,index)=>({...hit(`neighbor-${index}`,'neighbor',index+2).item,text:`Neighbor ${index} `.repeat(1000)}));
  let memory:AgentTools['preparedMemory'];
  await dispatchFixture({hits:[center],neighbors,inspect:tools=>{memory=tools.preparedMemory;}}).dispatch();
  assert.ok(memory);
  assert.ok(memory.items.some(item=>item.text.includes('CENTER_MARKER')),'a match cannot lose its whole budget to neighbors');
  assert.equal(memory.items[0]?.id,'center');
});

test('dispatch reserves a share for every distinct recent item rather than repeated copies',async()=>{
  const duplicate={...hit('duplicate','recent',20).item,text:'Repeated retained transcript '.repeat(500)};
  const fresh=Array.from({length:4},(_,index)=>({...hit(`new-${index}`,'recent',30-index).item,text:`RECENT_${index} ${'z'.repeat(7000)}`}));
  const recent=[duplicate,{...duplicate,id:'duplicate-copy',sequence:19},...fresh];
  let memory:AgentTools['preparedMemory'];
  await dispatchFixture({recent,inspect:tools=>{memory=tools.preparedMemory;}}).dispatch();
  for(let index=0;index<4;index++)assert.ok(memory?.items.some(item=>item.text.startsWith(`RECENT_${index}`)),`distinct recent evidence ${index} must have a reserved share`);
  assert.equal(memory?.items.filter(item=>item.text.startsWith('Repeated retained transcript')).length,1);
  assert.ok(memory!.items.reduce((sum,item)=>sum+item.text.length,0)<=24000);
  assert.ok(memory!.items.every(item=>item.cut));
});

test('agent search keeps canonical semantic status and partial-retrieval notice',async()=>{
  let result:unknown;
  await dispatchFixture({hits:[lexicalHit],inspect:async tools=>{result=await tools.search('review color');}}).dispatch();
  const parsed=SearchResultSchema.parse(result);
  assert.equal(parsed.semantic,'unavailable');assert.match(parsed.notice??'',/semantic.*not configured.*lexical only/i);
  assert.equal(parsed.hits[0]?.item.id,'lexical');
});

test('agent recent retrieval reads current owner evidence from every conversation',async()=>{
  const fresh={...hit('recent','recent',100).item,threadId:'another-thread'};
  await dispatchFixture({recent:[fresh],inspect:async tools=>{
    assert.ok(tools.recent,'hosted agent needs recent evidence');
    assert.deepEqual(await tools.recent(),[fresh]);
  }}).dispatch();
});

test('hosted agent native Magpie retrieval returns original identity without synthetic Anywhere evidence',async()=>{
  await dispatchFixture({native:true,inspect:async tools=>{
    assert.ok(tools.nativeSearch);assert.ok(tools.nativeRead);
    const found=await tools.nativeSearch('native original context');
    assert.deepEqual(found.hits.map(item=>[item.agent,item.sessionId]),[['codex','native-session']]);
    const read=await tools.nativeRead!({agent:'codex',sessionId:'native-session',query:'native'});
    assert.equal(read.agent,'codex');assert.equal(read.sessionId,'native-session');
    assert.equal(read.parts[0]?.text,'native original context');
  }}).dispatch();
});

test('dispatch budgets every ranked center before long neighboring evidence',async()=>{
  const ranked=Array.from({length:8},(_,index)=>({...hit(`center-${index}`,'lexical',index+10),item:{...hit(`center-${index}`,'lexical',index+10).item,text:`CENTER_${index} ${'c'.repeat(6500)}`}}));
  const neighbors=Array.from({length:4},(_,index)=>({...hit(`neighbor-${index}`,'lexical',index+1).item,text:`Neighbor ${index} ${'n'.repeat(6500)}`}));
  let memory:AgentTools['preparedMemory'];
  await dispatchFixture({hits:ranked,neighbors,inspect:tools=>{memory=tools.preparedMemory;}}).dispatch();
  for(const center of ranked)assert.ok(memory!.items.some(item=>item.id===center.item.id&&item.text.includes(center.item.text.slice(0,8))));
  const firstNeighbor=memory!.items.findIndex(item=>item.id.startsWith('neighbor-'));
  assert.ok(firstNeighbor<0||firstNeighbor>=ranked.length,'neighbor bodies cannot displace hit centers');
  assert.ok(memory!.items.reduce((sum,item)=>sum+item.text.length,0)<=24000);
});

test('memory truncation preserves provenance and avoids splitting Unicode surrogate pairs',async()=>{
  const center={...hit('unicode','lexical'),item:{...hit('unicode','lexical').item,text:`${'x'.repeat(5999)}\u{1F30D}after`}};
  let memory:AgentTools['preparedMemory'];
  await dispatchFixture({hits:[center],inspect:tools=>{memory=tools.preparedMemory;}}).dispatch();
  assert.deepEqual(memory!.items,[{...center.item,text:'x'.repeat(5999),cut:true}]);
});

test('a query over the embedding budget is fitted before it is embedded, and keyword search keeps the whole query',async()=>{
  const long='long run input '.repeat(300);
  const {store,calls}=fixture();
  const embeddings:Embeddings={model:'configured-model',async fitQuery(text){return text.slice(0,100);},async embed(...args){calls.embed.push(args);if(args[0][0]!.length>100)throw new AppError('embedding_context_exceeded','too long');return [[1,0]];}};
  const service=new AnywhereService({store:store as Store,embeddings});
  const result=await service.search(principal,{query:long,limit:12,mode:'hybrid'});
  assert.equal(result.semantic,'ready');
  assert.equal(calls.embed[0]![0][0],long.slice(0,100));
  assert.equal(calls.lexical[0]![1],long);
});

for(const mode of ['discuss','work'] as const)test(`${mode} dispatch still completes when all retrieval backends fail (even for input "0.")`,async()=>{
  const f=fixture({searchLexical:async()=>{throw timeout();},searchVector:async()=>{throw providerFailure();}},async()=>{throw providerFailure();});
  const recentItem={...hit('recent-only','recent',42).item,text:'Recent conversation evidence'};
  const run:Run={id:'run-zero',ownerId:'owner',threadId:'thread',input:'0.',requestId:'request-zero',mode,state:'running',output:'',createdAt:timestamp,updatedAt:timestamp};
  let prepared:AgentTools['preparedMemory'];let finished:Run|undefined;
  const store={
    ...f.store,
    async ownerPrincipals(){return [{...principal,admin:true}];},async authenticate(){return principal;},
    async getRun(){return run;},async claimRun(){return run;},async authorizeRun(){return principal;},async recentContext(){return [recentItem];},
    async fetchContext(){return [];},
    async updateRun(_id:string,state:Run['state'],output:string,error?:string){finished={...run,state,output,...(error?{error}:{})};return finished;},
  } satisfies Pick<Store,'searchLexical'|'searchVector'|'getRun'|'claimRun'|'authorizeRun'|'authenticate'|'ownerPrincipals'|'recentContext'|'fetchContext'|'updateRun'>;
  const service=new AnywhereService({store:store as unknown as Store,embeddings:f.embeddings,agent:{async run(input,tools){prepared=tools.preparedMemory;return `Answered ${input.input}`;}}});
  assert.equal(await service.tick(),true);
  assert.equal(finished?.state,'completed',JSON.stringify(finished));
  assert.equal(finished?.output,'Answered 0.');
  assert.deepEqual(prepared?.items,[recentItem]);
  assert.match(prepared?.notice??'',/memory search.*unavailable/i);
  assert.doesNotMatch(prepared?.notice??'',/private-|57014/);
});

test('dispatch still fails closed on a 4xx authorization denial during memory preparation',async()=>{
  const f=fixture({searchLexical:async()=>{throw new AppError('FORBIDDEN','Revoked grant',403);}});
  const run:Run={id:'run-denied',ownerId:'owner',threadId:'thread',input:'0.',requestId:'request-denied',mode:'discuss',state:'running',output:'',createdAt:timestamp,updatedAt:timestamp};
  let finished:Run|undefined;let agentCalled=false;
  const store={
    ...f.store,
    async ownerPrincipals(){return [{...principal,admin:true}];},async authenticate(){return principal;},
    async getRun(){return run;},async claimRun(){return run;},async authorizeRun(){return principal;},async recentContext(){return [];},
    async fetchContext(){return [];},
    async updateRun(_id:string,state:Run['state'],output:string,error?:string){finished={...run,state,output,...(error?{error}:{})};return finished;},
  } satisfies Pick<Store,'searchLexical'|'searchVector'|'getRun'|'claimRun'|'authorizeRun'|'authenticate'|'ownerPrincipals'|'recentContext'|'fetchContext'|'updateRun'>;
  const service=new AnywhereService({store:store as unknown as Store,embeddings:f.embeddings,agent:{async run(){agentCalled=true;return 'must not run';}}});
  assert.equal(await service.tick(),true);
  assert.equal(agentCalled,false);
  assert.equal(finished?.state,'failed');
});
