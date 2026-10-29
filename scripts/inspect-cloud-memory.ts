import{AnywhereClient}from'../src/client/index.js';import{loadClientConfig}from'../src/client/config.js';import{writeFile}from'node:fs/promises';
const client=new AnywhereClient(await loadClientConfig(process.env,'/home/you/nexora/internal/operation/workspaces/anywhere/state/cloud-client.json'));
console.log(JSON.stringify(await client.health()));
const resources=await client.listResources();console.log(JSON.stringify(resources.filter(r=>['project','thread'].includes(r.kind)).map(({id,kind,name,parentId})=>({id,kind,name,parentId}))));
const inventory=await client.historyInventory();await writeFile('/home/you/nexora/internal/operation/workspaces/anywhere/state/magpie-history-inventory.json',JSON.stringify(inventory),{mode:0o600});
console.log(JSON.stringify({history:inventory.sessions.length,gateway:inventory.sessions.filter(s=>s.source==='gateway').length,possiblyTruncated:inventory.possiblyTruncated}));
