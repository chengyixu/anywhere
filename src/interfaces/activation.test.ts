import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {schemaName} from '../infrastructure/postgres/migrations.js';

const source=await readFile(new URL('../../deploy/activate-memory-retrieval.mjs',import.meta.url),'utf8');
// Execute the helper's full body with CommonJS imports routed only to controlled boundaries.
const executable=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
const root='/controlled/anywhere',previous=`${root}/releases/previous`,release=`${root}/releases/memory-wechat-bullets-20261019`;
const entry=(target:string)=>`${target}/dist/interfaces/server.js`;
type Event={kind:string;fenced:boolean;[key:string]:unknown};
interface Options {active?:number;sending?:number;lockFails?:boolean;gateFails?:boolean;failReplacement?:boolean;lateReplacement?:boolean;rollbackFails?:boolean;keepOriginal?:boolean;signalFails?:boolean;foreignProcesses?:boolean;schema?:string;slowHealth?:boolean;rollbackSending?:boolean;}

async function activate(options:Options={}){
 const events:Event[]=[],logs:Array<Record<string,unknown>>=[],errors:Array<Record<string,unknown>>=[];
 const processes=new Map<number,string>([[101,entry(previous)]]);
 if(options.foreignProcesses){
  processes.set(701,'/other/dist/interfaces/server.js');
  processes.set(702,'/opt/pi/dist/cli.js');
  processes.set(703,'/usr/local/bin/herdr');
  processes.set(704,`${root}/current/deploy/native-core.mjs`);
 }
 let selected=previous,pendingLink='',now=0,fenceOwner:number|undefined,gateOwner:number|undefined,nextConnection=0,rollbackPolls=0;
 let attempted=false,pendingAdmission=false,queued=options.active??0,stagedSignalled=false,exitCode=0,healthAttempts=0;
 const record=(kind:string,extra:Record<string,unknown>={})=>events.push({kind,fenced:fenceOwner!==undefined,gated:gateOwner!==undefined,...extra});
 const admission=()=>{
  record('admission',{blocked:fenceOwner!==undefined});
  if(fenceOwner!==undefined)pendingAdmission=true;
  else{queued++;if(gateOwner===undefined)record('native-dispatch');}
 };
 function connection(){
  const id=++nextConnection;let transaction=false;
  return {
   async query(sql:string){
    record('query',{sql,connection:id});
    if(sql==='BEGIN')transaction=true;
    else if(/^SET(?: LOCAL)? (lock_timeout|statement_timeout)\s*=\s*'\d+(ms|s)'$/.test(sql)){}
    else if(sql==="SELECT pg_advisory_lock(hashtext('anywhere:claim-run'))"){
     if(options.gateFails)throw new Error('Controlled advisory lock timeout');
     gateOwner=id;record('gate-acquired');
    }else if(sql==="SELECT pg_advisory_unlock(hashtext('anywhere:claim-run'))"){
     assert.equal(gateOwner,id);record('gate-released');gateOwner=undefined;
    }else if(sql.startsWith('LOCK TABLE ')){
     if(options.lockFails)throw new Error('Controlled lock timeout');
     assert.equal(transaction,true,'Table locks require an explicit transaction');
     assert.match(sql,/^LOCK TABLE "activation_test"\.runs,\s*"activation_test"\.deliveries,\s*"activation_test"\.runtime_tasks IN SHARE ROW EXCLUSIVE MODE$/);
     fenceOwner=id;
    }else if(sql==='ROLLBACK'||sql==='COMMIT'){
     transaction=false;
     if(fenceOwner===id){
      record('unfence');fenceOwner=undefined;
      if(pendingAdmission){pendingAdmission=false;queued++;record('admission-resumed');}
     }
    }else if(sql.includes('SELECT count(*) AS count FROM')){
     const rollback=processes.has(202)&&events.some(e=>e.kind==='select'&&e.target===previous);
     const count=sql.includes('.runs ')?(sql.includes("('queued','running')")?queued:0):(options.sending??0)+(rollback&&options.rollbackSending?1:0);
     if(sql.includes('.runs ')&&!attempted){attempted=true;admission();}
     return {rows:[{count:String(count)}]};
    }else throw new Error(`Unexpected SQL: ${sql}`);
    return {rows:[]};
   },
   release(destroy?:boolean){
    record('client-release',{connection:id,destroy});
    if(destroy){
     if(fenceOwner===id){record('unfence');fenceOwner=undefined;}
     if(gateOwner===id){record('gate-released');gateOwner=undefined;}
    }
   },
  };
 }
 class Pool {
  constructor(){record('pool');}
  async connect(){record('connect');return connection();}
  async query(sql:string){return connection().query(sql);}
  async end(){record('pool-end');}
 }
 const fs={
  async readlink(path:string){assert.equal(path,`${root}/current`);return selected;},
  async stat(path:string){
   if(path===entry(release))return {isFile:()=>true};
   const pid=Number(/^\/proc\/(\d+)$/.exec(path)?.[1]);
   if(!processes.has(pid)){record('process-exited',{pid});throw Object.assign(new Error('Process exited'),{code:'ENOENT'});}
   if(pid===202&&stagedSignalled&&!options.rollbackSending){
    processes.delete(pid);if(!options.rollbackFails)processes.set(303,entry(previous));
   }
   return {isDirectory:()=>true};
  },
  async readFile(path:string){
   if(path===`${root}/private/core.env`)return `ANYWHERE_DATABASE_URL=postgresql://controlled.invalid/test\nANYWHERE_DB_SCHEMA=${options.schema??'activation_test'}\n`;
   const pid=Number(/^\/proc\/(\d+)\/cmdline$/.exec(path)?.[1]);
   const pathEntry=processes.get(pid);if(!pathEntry)throw Object.assign(new Error('Process exited'),{code:'ENOENT'});
   return `/controlled/node\0${pathEntry}\0`;
  },
  async readdir(path:string){
   assert.equal(path,'/proc');
   if(selected===previous&&events.some(e=>e.kind==='select'&&e.target===release)){
    rollbackPolls++;
    if(options.lateReplacement&&rollbackPolls===3)processes.set(202,entry(release));
    }
   record('snapshot',{pids:[...processes.keys()]});
   return [...processes.keys()].map(String);
  },
  async symlink(target:string,path:string){assert.equal(path,`${root}/.current-memory-retrieval-999`);pendingLink=target;},
  async rename(from:string,to:string){
   assert.equal(from,`${root}/.current-memory-retrieval-999`);assert.equal(to,`${root}/current`);
   selected=pendingLink;record('select',{target:selected});
   if(selected===previous&&!options.lateReplacement&&!options.keepOriginal&&!options.rollbackFails){
    if(!processes.has(101)&&!processes.has(202))processes.set(303,entry(previous));
   }
  },
  async unlink(path:string){assert.equal(path,`${root}/.current-memory-retrieval-999`);record('unlink');},
 };
 const fakeProcess={env:{ANYWHERE_ROOT:root},pid:999,get exitCode(){return exitCode;},set exitCode(value:number){exitCode=value;},
  kill(pid:number,signal:string){
   record('signal',{pid,signal});assert.equal(signal,'SIGTERM');
   if(pid===101&&options.signalFails)throw new Error('Controlled SIGTERM failure');
   if(!processes.has(pid))throw Object.assign(new Error('Process exited'),{code:'ESRCH'});
   if(pid===202&&options.lateReplacement){stagedSignalled=true;return true;}
   if(pid!==101||!options.keepOriginal)processes.delete(pid);
   if(pid===101&&!options.failReplacement)processes.set(202,entry(release));
   if(pid===202&&!options.rollbackFails)processes.set(303,entry(previous));
   return true;
  },
 };
 const require=(name:string)=>{
  if(name==='node:assert/strict')return assert;
  if(name==='node:fs/promises')return fs;
  if(name==='pg')return {Pool};
  if(name===`${previous}/dist/infrastructure/postgres/migrations.js`)return {schemaName};
  throw new Error(`Unmocked dependency: ${name}`);
 };
 let error:unknown;
 try{
  await runInNewContext(`(async()=>{${executable}\n})()`,{require,exports:{},process:fakeProcess,
   Date:{now:()=>now},AbortSignal,
   setTimeout:(resolve:()=>void,delay:number)=>{now+=delay;resolve();},
   fetch:async(url:string)=>{
    assert.equal(url,'http://127.0.0.1:4875/api/health');
    healthAttempts++;
    const recovery=fenceOwner===undefined;
    record('startup-recovery',{ok:recovery});
    const ok=(selected===previous||!options.failReplacement)&&(!options.slowHealth||healthAttempts>8);
    record('health',{target:selected,ok,recovery});
    return {ok,json:async()=>({database:'ready',agent:'ready',archive:'ready',embeddings:'ready'})};
   },
   console:{log:(value:string)=>logs.push(JSON.parse(value)),error:(value:string)=>errors.push(JSON.parse(value))},
  });
 }catch(caught){error=caught;}
 return {events,logs,errors,error,selected,processes,exitCode};
}

test('activation fences admission through original exit and gates native dispatch until replacement health',async()=>{
 const result=await activate();
 assert.equal(result.error,undefined);
 assert.equal(result.selected,release);
 assert.equal(result.logs[0]?.pid,202);
 assert.equal(result.events.some(e=>e.kind==='native-dispatch'),false,'No native task may dispatch between the idle read and replacement verification');
 assert.deepEqual(result.events.filter(e=>e.kind==='admission').map(e=>e.blocked),[true]);
 for(const event of result.events.filter(e=>['select','signal'].includes(e.kind)))assert.equal(event.fenced,true,`${event.kind} escaped the admission fence`);
 const health=result.events.findIndex(e=>e.kind==='health'&&e.ok);
 const exited=result.events.findIndex(e=>e.kind==='process-exited'&&e.pid===101);
 const unfence=result.events.findIndex(e=>e.kind==='unfence');
 assert.ok(exited>=0&&exited<unfence&&unfence<health,'Release table locks only after exact original exit and before startup health');
 assert.ok(result.events.findIndex(e=>e.kind==='admission-resumed')<health);
 assert.ok(result.events.findIndex(e=>e.kind==='gate-released')>health);
 assert.ok(result.events.filter(e=>e.kind==='health').every(e=>!e.fenced&&e.gated));
 const databaseEvents=result.events.filter(e=>e.kind==='query');
 assert.equal(new Set(databaseEvents.map(e=>e.connection)).size,1,'All transaction queries must use the pinned connection');
 const lock=databaseEvents.findIndex(e=>String(e.sql).startsWith('LOCK TABLE '));
 assert.ok(lock>=0&&lock<databaseEvents.findIndex(e=>String(e.sql).includes('SELECT count')));
 const gate=databaseEvents.findIndex(e=>e.sql==="SELECT pg_advisory_lock(hashtext('anywhere:claim-run'))");
 assert.ok(gate>=0&&gate<lock);
 assert.ok(databaseEvents.slice(0,gate).some(e=>/^SET lock_timeout\s*=\s*'\d+(ms|s)'$/.test(String(e.sql))));
});

test('rollback reconciles a staged core that appears after its first process snapshot',async()=>{
 const result=await activate({failReplacement:true,lateReplacement:true});
 assert.equal(result.error,undefined);
 assert.equal(result.exitCode,1);
 assert.deepEqual(result.errors.map(e=>({rolledBack:e.rolledBack,pid:e.pid})),[{rolledBack:true,pid:303}]);
 assert.equal(result.selected,previous);
 assert.equal(result.processes.has(202),false);
 assert.equal(result.events.filter(e=>e.kind==='signal'&&e.pid===202).length,1,'Send each staged core SIGTERM once even while it remains visible');
 assert.ok(result.events.filter(e=>e.kind==='snapshot').length>3);
 for(const event of result.events.filter(e=>e.kind==='signal'))assert.equal(event.fenced,true,`${event.kind} escaped the rollback fence`);
 const health=result.events.findLastIndex(e=>e.kind==='health'&&e.ok);
 assert.ok(result.events.findIndex(e=>e.kind==='gate-released')>health);
 assert.ok(result.events.filter(e=>e.kind==='health').every(e=>!e.fenced&&e.gated));
 const late=result.events.findIndex(e=>e.kind==='snapshot'&&(e.pids as number[]).includes(202));
 assert.equal(result.events[late]?.fenced,false,'Wait for a late staged process without holding startup write locks');
});

test('a bounded fence acquisition failure leaves selection and processes untouched',async()=>{
 const result=await activate({lockFails:true});
 assert.match(String(result.error),/lock timeout/i);
 assert.equal(result.events.some(e=>['select','signal','health'].includes(e.kind)),false);
 assert.equal(result.events.some(e=>e.kind==='client-release'),true);
 assert.equal(result.events.at(-1)?.kind,'pool-end');
});

for(const state of ['active','sending'] as const)test(`activation refuses ${state} work under the fence before selecting a release`,async()=>{
 const result=await activate({[state]:1});
 assert.match(String(result.error),/existing application work|in-flight replies/);
 assert.equal(result.events.some(e=>['select','signal'].includes(e.kind)),false);
 assert.ok(result.events.filter(e=>e.kind==='query'&&String(e.sql).includes('SELECT count')).every(e=>e.fenced));
 assert.equal(result.events.some(e=>e.kind==='unfence'),true);
 assert.equal(result.events.at(-1)?.kind,'pool-end');
});

test('activation matches only known core entrypoints and preserves interactive Pi and Herdr',async()=>{
 const result=await activate({foreignProcesses:true});
 assert.equal(result.error,undefined);
 assert.deepEqual(result.events.filter(e=>e.kind==='signal').map(e=>e.pid),[101]);
 assert.deepEqual([701,702,703,704].map(pid=>result.processes.has(pid)),[true,true,true,true]);
 assert.equal(result.logs[0]?.pid,202);
});

test('rollback does not accept an original core that is still shutting down',async()=>{
 const result=await activate({failReplacement:true,keepOriginal:true});
 assert.ok(result.error);
 assert.equal(result.errors.some(e=>e.rolledBack===true),false);
 assert.equal(result.errors.some(e=>e.rolledBack===false),true);
 assert.equal(result.events.some(e=>e.kind==='unfence'),true,'An unrecoverable failure must release the fence');
 assert.equal(result.events.at(-1)?.kind,'pool-end');
});

test('rollback may verify the untouched original when its initial SIGTERM was rejected',async()=>{
 const result=await activate({signalFails:true});
 assert.equal(result.error,undefined);
 assert.equal(result.exitCode,1);
 assert.equal(result.errors[0]?.rolledBack,true);
 assert.equal(result.errors[0]?.pid,101);
});

test('unrecoverable rollback reports failure and releases the pinned transaction',async()=>{
 const result=await activate({failReplacement:true,lateReplacement:true,rollbackFails:true});
 assert.ok(result.error);
 assert.equal(result.errors.some(e=>e.rolledBack===true),false);
 assert.equal(result.errors.some(e=>e.rolledBack===false),true);
 assert.equal(result.events.some(e=>e.kind==='unfence'),true);
 assert.equal(result.events.filter(e=>e.kind==='client-release').length,1);
 assert.equal(result.events.at(-1)?.kind,'pool-end');
});

test('slow replacement health leaves startup recovery unblocked while claims stay gated',async()=>{
 const result=await activate({slowHealth:true});
 assert.equal(result.error,undefined);
 assert.equal(result.logs[0]?.pid,202);
 const health=result.events.filter(e=>e.kind==='health');
 assert.ok(health.length>8);
 assert.ok(health.every(e=>e.recovery===true&&e.gated&&!e.fenced));
 assert.equal(result.events.some(e=>e.kind==='native-dispatch'),false);
});

test('rollback defers instead of terminating a late staged core with an in-flight reply',async()=>{
 const result=await activate({failReplacement:true,lateReplacement:true,rollbackSending:true});
 assert.equal(result.exitCode,1);
 assert.equal(result.selected,release,'Preserve the staged selection while its reply is in flight');
 assert.equal(result.processes.has(202),true);
 assert.equal(result.events.some(e=>e.kind==='signal'&&e.pid===202),false);
 assert.equal(result.errors.some(e=>e.rolledBack===true),false);
 assert.equal(result.errors.some(e=>e.rollbackDeferred===true),true);
 assert.equal(result.events.at(-1)?.kind,'pool-end');
});

test('bounded advisory gate acquisition failure leaves selection and processes untouched',async()=>{
 const result=await activate({gateFails:true});
 assert.match(String(result.error),/advisory lock timeout/i);
 assert.equal(result.events.some(e=>['select','signal','health'].includes(e.kind)),false);
 assert.equal(result.events.at(-1)?.kind,'pool-end');
});

test('invalid schemas are rejected before opening a database connection',async()=>{
 const result=await activate({schema:'bad; DROP TABLE runs'});
 assert.match(String(result.error),/Invalid PostgreSQL schema name/);
 assert.equal(result.events.some(e=>e.kind==='pool'),false);
 assert.equal(result.events.some(e=>e.kind==='signal'),false);
});
