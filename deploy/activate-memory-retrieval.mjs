import assert from 'node:assert/strict';
import {readFile,readdir,readlink,stat,symlink,rename,unlink} from 'node:fs/promises';
import pg from 'pg';

const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const release=`${root}/releases/memory-wechat-bullets-20261019`;
const current=`${root}/current`;
const previous=await readlink(current);
assert.notEqual(previous,release,'Release is already selected; inspect before repeating activation');
assert.ok((await stat(`${release}/dist/interfaces/server.js`)).isFile());
const env={};
for(const line of (await readFile(`${root}/private/core.env`,'utf8')).split('\n')){
 if(!line||line.startsWith('#'))continue;
 const index=line.indexOf('=');assert.ok(index>0);
 env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');
}
const {schemaName}=await import(`${previous}/dist/infrastructure/postgres/migrations.js`);
const schema=schemaName(env.ANYWHERE_DB_SCHEMA);
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL,connectionTimeoutMillis:10000});
const entries=new Set([previous,release].map(target=>`${target}/dist/interfaces/server.js`));
let client,transaction=false;
async function fence(){
 if(transaction)return;
 await client.query('BEGIN');transaction=true;
 await client.query(`LOCK TABLE ${schema}.runs, ${schema}.deliveries, ${schema}.runtime_tasks IN SHARE ROW EXCLUSIVE MODE`);
}
async function unfence(){
 if(transaction){await client.query('ROLLBACK');transaction=false;}
}
async function work(initial=false){
 const active=Number((await client.query(`SELECT count(*) AS count FROM ${schema}.runs WHERE state ${initial?"IN ('queued','running')":"= 'running'"}`)).rows[0].count);
 const sending=Number((await client.query(`SELECT count(*) AS count FROM ${schema}.deliveries WHERE state='sending'`)).rows[0].count);
 return {active,sending};
}
async function cores(){
 const found=[];
 for(const name of(await readdir('/proc')).filter(n=>/^\d+$/.test(n))){
  try{const args=(await readFile(`/proc/${name}/cmdline`,'utf8')).split('\0');if(entries.has(args[1]))found.push({pid:Number(name),entry:args[1]});}catch{}
 }
 return found;
}
const swap=`${root}/.current-memory-retrieval-${process.pid}`;
async function select(target){await symlink(target,swap);await rename(swap,current);}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function exited(pid,deadline){
 while(Date.now()<deadline){
  try{await stat(`/proc/${pid}`);}catch(error){if(error.code==='ENOENT'||error.code==='ESRCH')return;throw error;}
  await pause(100);
 }
 throw new Error('Stopped core did not exit in time');
}
async function healthy(core){
 try{const response=await fetch('http://127.0.0.1:4875/api/health',{signal:AbortSignal.timeout(3000)});const h=await response.json();if(response.ok&&['database','agent','archive','embeddings'].every(k=>h[k]==='ready'))return {pid:core.pid,health:h};}catch{}
}
async function ready(target,oldPid){
 const deadline=Date.now()+90000;
 while(Date.now()<deadline){
  const found=await cores();
  if(found.length===1&&found[0].pid!==oldPid&&found[0].entry===`${target}/dist/interfaces/server.js`){
   const verified=await healthy(found[0]);if(verified)return verified;
  }
  await pause(1000);
 }
 throw new Error('Selected core did not become healthy in time');
}
async function rollback(original,originalStopped){
 const deadline=Date.now()+90000,stopped=new Set();
 async function guard(){
  await fence();
  const busy=await work();
  if(busy.active||busy.sending){
   // Keep the staged selection and its live work; never interrupt an in-flight reply.
   await select(release);await unfence();
   return {rolledBack:false,rollbackDeferred:true,release,...busy};
  }
 }
 const deferred=await guard();if(deferred)return deferred;
 await select(previous);
 if(originalStopped)await exited(original.pid,deadline);
 await unfence();
 while(Date.now()<deadline){
  const found=await cores();
  for(const core of found.filter(core=>core.entry===`${release}/dist/interfaces/server.js`)){
   if(stopped.has(core.pid))continue;
   const deferred=await guard();if(deferred)return deferred;
   stopped.add(core.pid);
   try{process.kill(core.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}
   await exited(core.pid,deadline);
   // The dedicated launcher waits five seconds after exit. Release promptly so
   // the previous core's startup recovery can write before its 5s lock timeout.
   await unfence();
  }
  if(found.length===1&&found[0].entry===`${previous}/dist/interfaces/server.js`&&(!originalStopped||found[0].pid!==original.pid)){
   const verified=await healthy(found[0]);if(verified)return {rolledBack:true,release:previous,...verified};
  }
  // A launcher may already have resolved the staged entrypoint: inspect every
  // snapshot and fence each newly observed staged core before stopping it.
  await pause(1000);
 }
 throw new Error('Previous core did not become healthy in time');
}
try{
 client=await pool.connect();
 await client.query("SET lock_timeout = '5s'");
 // claimRun uses this exact key. A session gate survives ROLLBACK, pauses run
 // execution (including native dispatch), and leaves recoverRuns writes free.
 await client.query("SELECT pg_advisory_lock(hashtext('anywhere:claim-run'))");
 await fence();
 const {active,sending}=await work(true);
 assert.equal(active,0,'Wait for existing application work before switching releases');
 assert.equal(sending,0,'Wait for in-flight replies before switching releases');
 const original=await cores();
 assert.equal(original.length,1,'Expected exactly one core');
 assert.equal(original[0].entry,`${previous}/dist/interfaces/server.js`);
 let originalStopped=false;
 try{
  await select(release);
  process.kill(original[0].pid,'SIGTERM');originalStopped=true;
  await exited(original[0].pid,Date.now()+90000);
  // Table locks pause admission through graceful shutdown; existing application
  // queries may hit their 5s lock/10s statement timeouts. Release on exact exit,
  // before replacement startup, keeping only the claim gate through 90s health.
  await unfence();
  const verified=await ready(release,original[0].pid);
  console.log(JSON.stringify({previous,release,coreOnly:true,...verified}));
 }catch(error){
  process.exitCode=1;
  try{console.error(JSON.stringify(await rollback(original[0],originalStopped)));}
  catch(rollbackError){
   console.error(JSON.stringify({rolledBack:false,error:'Previous core recovery could not be verified; admission and claim fences will be released'}));
   throw new AggregateError([error,rollbackError],'Activation failed and rollback could not be verified');
  }
 }
}finally{
 await unlink(swap).catch(()=>{});
 try{await unfence();}
 // Destroy the pinned connection so its session advisory gate is always released.
 finally{client?.release(true);await pool.end();}
}
