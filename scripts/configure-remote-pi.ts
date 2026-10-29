import {writeFile,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {AnywhereClient} from '../src/client/index.js';
import {loadClientConfig} from '../src/client/config.js';
const state=resolve(process.argv[2]!);
const client=new AnywhereClient(await loadClientConfig(process.env,resolve(state,'cloud-client.json')));
const resources=await client.listResources();
const project=resources.find(r=>r.id==='006e6f74-3af6-4228-982b-f7a995ecaab7');
if(!project)throw new Error('Existing inbox project required');
let source=resources.find(r=>r.kind==='source'&&r.config.remotePi==='selfhost');
source??=await client.createResource({kind:'source',name:'your server Pi · SSH Herdr',enabled:true,config:{remotePi:'selfhost'},capabilities:['context.search','context.fetch']});
let thread=resources.find(r=>r.kind==='thread'&&r.config.remotePi==='selfhost');
thread??=await client.createResource({kind:'thread',name:'Remote Pi',parentId:project.id,enabled:true,config:{remotePi:'selfhost'},capabilities:[]});
const projects=resources.filter(r=>r.kind==='project'&&r.enabled).map(r=>r.id);
const path=resolve(state,'remote-pi-client.json');
let existing=false;try{await readFile(path);existing=true;}catch{}
if(!existing){
 const grant=await client.createToken({subjectId:source.id,projectIds:projects,label:'your server ordinary Pi memory'});
 await writeFile(path,JSON.stringify({baseUrl:'https://anywhere.example.com',token:grant.token}),{mode:0o600});
 await writeFile(resolve(state,'remote-pi-grant.json'),JSON.stringify({id:grant.id,sourceId:source.id,projectIds:projects}),{mode:0o600});
}
await writeFile(resolve(state,'remote-pi-binding.json'),JSON.stringify({sourceId:source.id,projectId:project.id,threadId:thread.id,magpieUrl:'https://magpie-api.example.com/v1',memoryScope:'all-authorized'}),{mode:0o600});
console.log(JSON.stringify({sourceId:source.id,projectId:project.id,threadId:thread.id,memoryProjects:projects.length}));
