import assert from 'node:assert/strict';
import{createHash,randomUUID}from'node:crypto';
import{writeFile}from'node:fs/promises';
import{AnywhereClient}from'../src/client/index.js';
import{loadClientConfig}from'../src/client/config.js';
const client=new AnywhereClient(await loadClientConfig(process.env,'/home/you/nexora/internal/operation/workspaces/anywhere/state/cloud-client.json'));
const projectId='69ef2253-e89d-4ec9-ad20-0d13b6893e51';
const stamp=randomUUID().slice(0,8);const fact=`orchid-${stamp}`;
const thread=await client.createResource({kind:'thread',name:`Remote Pi memory acceptance ${stamp}`,parentId:projectId,enabled:true,config:{},capabilities:[]});
async function complete(id:string){
 const deadline=Date.now()+180000;
 while(Date.now()<deadline){const run=await client.getRun(id);if(['completed','failed','cancelled','unknown'].includes(run.state)){assert.equal(run.state,'completed',run.error);return run;}await new Promise(r=>setTimeout(r,1000));}throw new Error('Run did not complete; inspect before any resubmission');
}
const remember=await client.submitRun({projectId,threadId:thread.id,requestId:randomUUID(),mode:'discuss',input:`Retain this verification fact in our shared project conversation: the remote review label is ${fact}. Reply with the exact label.`});
const remembered=await complete(remember.id);assert.ok(remembered.output.includes(fact));
const sync=await client.syncArchive();
const hits=await client.search({query:fact,projectId,limit:12,mode:'lexical'});assert.ok(hits.hits.some(h=>h.item.text.includes(fact)),'Discussion must be retained in the core');
const inbox='006e6f74-3af6-4228-982b-f7a995ecaab7';
const workThread=await client.createResource({kind:'thread',name:`Work from core memory ${stamp}`,parentId:inbox,enabled:true,config:{},capabilities:[]});
const filename=`remote-review-${stamp}.txt`;
const work=await client.submitRun({projectId:inbox,threadId:workThread.id,requestId:randomUUID(),mode:'work',input:`Fetch the remote review label retained in the project conversation named "Remote Pi memory acceptance ${stamp}". Use your normal write tool to create ${filename} in your current working directory containing only that exact label. Do not guess; use core evidence. Then report the absolute file path.`});
const worked=await complete(work.id);
await client.syncArchive();
const retained=await client.search({query:filename,projectId:inbox,limit:12,mode:'lexical'});assert.ok(retained.hits.length,'Work result must be retained');
const hash=createHash('sha256').update(JSON.stringify([worked.ownerId,worked.projectId,worked.threadId])).digest('hex');
const result={rememberRunId:remember.id,workRunId:work.id,projectId,threadId:thread.id,workThreadId:workThread.id,fact,filename,path:`/opt/anywhere/state/pi-sessions/${hash}/${filename}`,output:worked.output,retainedEvidenceIds:hits.hits.map(h=>h.item.id),syncErrors:sync.errors.length};
await writeFile('/home/you/nexora/internal/operation/workspaces/anywhere/artifacts/implementation/remote-pi-cloud-acceptance-20261016.json',JSON.stringify(result,null,2));
console.log(JSON.stringify(result));
