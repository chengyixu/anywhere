import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,writeFile} from 'node:fs/promises';
import {AnywhereClient} from '../src/client/index.js';
import {loadClientConfig} from '../src/client/config.js';

const workspace='/home/you/nexora/internal/operation/workspaces/anywhere';
const config={...await loadClientConfig(process.env,`${workspace}/state/cloud-client.json`),baseUrl:'http://127.0.0.1:14875'};
const client=new AnywhereClient(config);
const setup=JSON.parse(await readFile(`${workspace}/state/telegram-enabled-20261016.json`,'utf8'));
const original=JSON.parse(await readFile(`${workspace}/artifacts/implementation/remote-pi-cloud-acceptance-20261016.json`,'utf8'));
const runId='6538e84c-3a87-46b2-bca4-71347ce0ae9d';
const deadline=Date.now()+180000;
let run=await client.getRun(runId);
while(!['completed','failed','cancelled','unknown'].includes(run.state)&&Date.now()<deadline){await new Promise(r=>setTimeout(r,1500));run=await client.getRun(runId);}
assert.equal(run.state,'completed',run.error??'Acceptance did not complete; inspect before resubmitting');
assert.equal(run.mode,'work');
assert.equal(run.targetId,undefined);
assert.equal(run.threadId,setup.threadId);
assert.ok(run.output.includes(original.fact));
assert.ok(run.output.includes('telegram-memory-proof-20261016.txt'));
const resources=await client.listResources();
const binding=resources.find(r=>r.id===setup.bindingId)!;
assert.deepEqual(binding.config.execution,{mode:'work'});
const wechat=resources.find(r=>r.id==='c8e118e3-1140-459c-a6c0-d2c8f332368f')!;
assert.equal(wechat.revision,4);
assert.deepEqual(wechat.config.execution,{mode:'work'});
const health=await client.health();
for(const key of ['database','agent','archive','embeddings'] as const)assert.equal(health[key],'ready');
const status=await fetch(`${config.baseUrl}/api/socials/${setup.connectionId}/status`,{headers:{authorization:`Bearer ${config.token}`},redirect:'error',signal:AbortSignal.timeout(15000)});
assert.equal(status.status,200);
const channel=await status.json() as {state:string};
assert.equal(channel.state,'ready');
let evidence;
while(Date.now()<deadline){
 const {stdout}=await promisify(execFile)('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','BindInterface=en0','your-host','/opt/anywhere/bin/node /opt/anywhere/current/scripts/inspect-telegram.mjs evidence'],{timeout:20000,maxBuffer:100000});
 evidence=JSON.parse(stdout);
 const acceptance=evidence.inputs.find((i:{run_id:string})=>i.run_id===runId);
 assert.ok(acceptance);
 if(['accepted','failed','unknown'].includes(acceptance.delivery_state)){assert.equal(acceptance.delivery_state,'accepted',acceptance.delivery_error);break;}
 await new Promise(r=>setTimeout(r,2000));
}
const acceptance=evidence.inputs.find((i:{run_id:string})=>i.run_id===runId);
assert.equal(acceptance.delivery_state,'accepted','Delivery is unresolved; do not resend');
const directoryKey=(await import('node:crypto')).createHash('sha256').update(JSON.stringify([run.ownerId,run.projectId,run.threadId])).digest('hex');
const file=`/opt/anywhere/state/pi-sessions/${directoryKey}/telegram-memory-proof-20261016.txt`;
const proofCode=`import{readFile,readdir}from'node:fs/promises';const file=${JSON.stringify(file)};const contents=await readFile(file,'utf8');const directory=file.slice(0,file.lastIndexOf('/'));const tools=[];for(const name of(await readdir(directory)).filter(n=>n.endsWith('.jsonl'))){for(const line of(await readFile(directory+'/'+name,'utf8')).split('\\n').filter(Boolean)){const entry=JSON.parse(line);for(const c of entry.message?.content??[])if(c.type==='toolCall')tools.push(c.name);}}console.log(JSON.stringify({file,contents,tools}));`;
const command=`/opt/anywhere/bin/node --input-type=module -e '${proofCode.replaceAll("'","'\\''")}'`;
const {stdout:proofOutput}=await promisify(execFile)('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','BindInterface=en0','your-host',command],{timeout:20000,maxBuffer:100000});
const proof=JSON.parse(proofOutput) as {file:string;contents:string;tools:string[]};
assert.equal(proof.contents,original.fact);
for(const tool of ['context_search','context_read','write','read'])assert.ok(proof.tools.includes(tool));
const retained=await client.search({projectId:run.projectId,query:original.fact,mode:'lexical',limit:20});
const retainedHits=retained.hits.filter(hit=>hit.item.threadId===run.threadId);
assert.ok(retainedHits.some(hit=>hit.item.role==='assistant'&&hit.item.text.includes('telegram-memory-proof-20261016.txt')));
const report={verifiedAt:new Date().toISOString(),botUrl:'https://t.me/nexora_anywhere_bot',setup,health,channel,acceptance:{runId,eventId:acceptance.data.eventId,messageId:acceptance.data.messageId,state:run.state,mode:run.mode,output:run.output,expectedFact:original.fact,deliveryState:acceptance.delivery_state,externalId:acceptance.external_id},proof,retainedEvidenceIds:retainedHits.map(hit=>hit.item.id),wechat:{revision:wechat.revision,unchanged:true}};
await writeFile(`${workspace}/artifacts/implementation/telegram-live-20261016.json`,JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
