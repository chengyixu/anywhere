import{readFile,writeFile}from'node:fs/promises';
import{AnywhereClient}from'../src/client/index.js';import{loadClientConfig}from'../src/client/config.js';
const state='/home/you/nexora/internal/operation/workspaces/anywhere/state';
const client=new AnywhereClient(await loadClientConfig(process.env,`${state}/cloud-client.json`));
const registration=JSON.parse(await readFile(`${state}/herdr-registration.json`,'utf8'));
const native=JSON.parse(await readFile('/home/you/nexora/internal/operation/workspaces/anywhere/artifacts/implementation/herdr-enrollment-inventory-20261016.json','utf8'));
const inventory=await client.historyInventory();const bindings=await client.listBindings();const resources=await client.listResources();
const report:{adopted:unknown[];unmapped:unknown[];errors:unknown[]}={adopted:[],unmapped:[],errors:[]};
for(const session of inventory.sessions){
 if(bindings.some(b=>b.agent===session.agent&&b.gatewaySessionId===session.id))continue;
 const matches=native.agents.filter((a:any)=>a.agent===session.agent&&(a.agent_session?.value===session.id||a.agent_session?.value?.endsWith(`_${session.id}.jsonl`)||a.agent_session?.value?.endsWith(`/${session.id}.jsonl`)));
 const projects=[...new Set(matches.map((a:any)=>registration.projects[a.workspace_id]).filter(Boolean))] as string[];
 if(projects.length!==1){report.unmapped.push({agent:session.agent,id:session.id,reason:'No unique registered native session/project identity'});continue;}
 const projectId=projects[0]!;const project=resources.find(r=>r.id===projectId)!;
 let thread=resources.find(r=>r.kind==='thread'&&r.config.importedGatewaySession===session.id&&r.config.importedAgent===session.agent);
 thread??=await client.createResource({kind:'thread',name:`${session.agent} · ${session.id.slice(0,8)} · ${project.name}`,parentId:projectId,enabled:true,config:{importedGatewaySession:session.id,importedAgent:session.agent},capabilities:[]});resources.push(thread);
 try{const result=await client.adoptHistory({sourceId:registration.sourceId,projectId,threadId:thread.id,agent:session.agent,sessionId:session.id});report.adopted.push({agent:session.agent,id:session.id,projectId,threadId:thread.id,imported:result.sync.imported,errors:result.sync.errors});}
 catch(error){report.errors.push({agent:session.agent,id:session.id,message:error instanceof Error?error.message:'Adoption failed'});}
 await writeFile(`${state}/history-adoption-20261016.json`,JSON.stringify(report,null,2),{mode:0o600});
}
await writeFile(`${state}/history-adoption-20261016.json`,JSON.stringify(report,null,2),{mode:0o600});
const socials=await client.listResources('social');const route=socials.find(r=>r.id==='c8e118e3-1140-459c-a6c0-d2c8f332368f')!;
const updated=await client.updateResource(route.id,{config:{...route.config,execution:{mode:'work'}}},route.revision);
console.log(JSON.stringify({adopted:report.adopted,unmapped:report.unmapped.length,errors:report.errors,wechat:{mode:updated.config.execution}}));
