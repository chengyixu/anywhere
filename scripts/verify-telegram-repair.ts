import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {AnywhereClient} from '../src/client/index.js';
import {loadClientConfig} from '../src/client/config.js';

const workspace='/home/you/nexora/internal/operation/workspaces/anywhere';
const config={...await loadClientConfig(process.env,`${workspace}/state/cloud-client.json`),baseUrl:'http://127.0.0.1:14875'};
const client=new AnywhereClient(config);
const threadId='a256c425-fa7b-4263-883b-fb436093b332';
const after=process.argv[2];
const query=process.argv[3]??'我的求职进度怎么样了';
const reportName=process.argv[4]??'telegram-repair-20261017';
assert.match(reportName,/^[a-z0-9-]+$/);
assert.ok(after&&Number.isFinite(Date.parse(after)),'Pass the recorded UTC acceptance start time; do not submit another run to discover it');
const deadline=Date.now()+180000;
let run;
while(Date.now()<deadline){
 run=(await client.listRuns(threadId)).filter(r=>r.input===query&&r.createdAt>after).sort((a,b)=>b.createdAt.localeCompare(a.createdAt))[0];
 if(run&&['completed','failed','cancelled','unknown'].includes(run.state))break;
 await new Promise(r=>setTimeout(r,1500));
}
assert.ok(run,'No new Telegram repair acceptance run; inspect before submitting another');
assert.equal(run.state,'completed',run.error??'Acceptance is unresolved; do not resubmit');
assert.equal(run.mode,'work');assert.equal(run.targetId,undefined);
assert.ok(run.output.trim());
let delivery;
while(Date.now()<deadline){
 const {stdout}=await promisify(execFile)('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','BindInterface=en0','your-host','/opt/anywhere/bin/node /opt/anywhere/current/scripts/inspect-telegram.mjs evidence'],{timeout:20000,maxBuffer:200000});
 delivery=JSON.parse(stdout).inputs.find((i:{run_id:string})=>i.run_id===run!.id);
 if(delivery&&['accepted','failed','unknown'].includes(delivery.delivery_state))break;
 await new Promise(r=>setTimeout(r,1500));
}
assert.equal(delivery?.delivery_state,'accepted','Reply outcome unresolved; do not send again');
const resources=await client.listResources();
const wechat=resources.find(resource=>resource.id==='c8e118e3-1140-459c-a6c0-d2c8f332368f');
assert.ok(wechat);assert.equal(wechat.revision,3);
const execution=wechat.config.execution as {mode:string;targetId?:string};
assert.equal(execution.mode,'work');assert.equal(execution.targetId,undefined);
const health=await client.health();
for(const key of ['database','agent','archive','embeddings'] as const)assert.equal(health[key],'ready');
const directoryKey=createHash('sha256').update(JSON.stringify([run.ownerId,run.projectId,run.threadId])).digest('hex');
const inspectCode=`import{readFile,readdir}from'node:fs/promises';const directory=${JSON.stringify(`/opt/anywhere/state/pi-sessions/${directoryKey}`)};const entries=[];for(const file of(await readdir(directory)).filter(name=>name.endsWith('.jsonl'))){for(const line of(await readFile(directory+'/'+file,'utf8')).split('\\n').filter(Boolean)){const entry=JSON.parse(line);if(entry.timestamp>=${JSON.stringify(run.createdAt)}&&entry.timestamp<=${JSON.stringify(run.updatedAt)})entries.push(entry);}}const memory=entries.find(entry=>entry.type==='custom_message'&&entry.customType==='anywhere-core-memory');const prepared=memory?JSON.parse(memory.content.slice(memory.content.indexOf('\\n')+1)):undefined;const tools=entries.flatMap(entry=>(entry.message?.content??[]).filter(content=>content.type==='toolCall').map(content=>content.name));console.log(JSON.stringify({preparedItems:prepared?.items?.length??0,notice:prepared?.notice,evidenceIds:prepared?.items?.map(item=>item.id)??[],tools}));`;
const {stdout:piOutput}=await promisify(execFile)('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','BindInterface=en0','your-host',`/opt/anywhere/bin/node --input-type=module -e '${inspectCode.replaceAll("'","'\\''")}'`],{timeout:20000,maxBuffer:200000});
const pi=JSON.parse(piOutput) as {preparedItems:number;notice:string;evidenceIds:string[];tools:string[]};
assert.ok(pi.preparedItems>0,'Run did not receive retained core memory');
assert.match(pi.notice,/7 authorized projects/);
const report={verifiedAt:new Date().toISOString(),runId:run.id,query:run.input,state:run.state,mode:run.mode,createdAt:run.createdAt,updatedAt:run.updatedAt,deliveryState:delivery.delivery_state,externalId:delivery.external_id,pi,wechat:{revision:wechat.revision,unchanged:true},health,output:run.output};
await writeFile(`${workspace}/state/${reportName}.json`,JSON.stringify(report,null,2),{mode:0o600});
console.log(JSON.stringify({...report,output:undefined,outputCharacters:run.output.length}));
