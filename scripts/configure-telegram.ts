import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {AnywhereClient} from '../src/client/index.js';
import {loadClientConfig} from '../src/client/config.js';
import {ResourceSchema} from '../src/contracts/index.js';

const workspace=process.env.ANYWHERE_WORKSPACE??resolve(new URL('../state',import.meta.url).pathname);
const connectionId='f3a11758-d45b-4f5b-97dd-91aa026b1727';
const config={...await loadClientConfig(process.env,`${workspace}/state/cloud-client.json`),baseUrl:'http://127.0.0.1:14875'};
const client=new AnywhereClient(config);

try {
 const connection=(await client.listResources('social')).find(r=>r.id===connectionId);
 assert.ok(connection,'Prepared Telegram connection is missing');
 assert.equal(connection.enabled,false,'Credential setup requires disabled intake');
 assert.equal(connection.config.accountId,undefined,'Credential already configured; inspect before replacing');
 const extraction='(() => {if(location.href!=="https://web.telegram.org/a/#93372553")throw new Error("Unexpected chat");const message=document.querySelector("#message-3815")?.innerText||"";if(!message.includes("t.me/nexora_anywhere_bot"))throw new Error("New bot message missing");const tokens=message.match(/\\b\\d{5,15}:[A-Za-z0-9_-]{20,}\\b/g)||[];if(tokens.length!==1)throw new Error("Credential is ambiguous");return {token:tokens[0]};})()';
 const {stdout}=await promisify(execFile)('opencli',['--profile','opencli-main','browser','anywhere-telegram','eval',extraction],{timeout:20000,maxBuffer:16384});
 let token=(JSON.parse(stdout) as {token:string}).token;
 assert.match(token,/^[0-9]+:[A-Za-z0-9_-]+$/);
 const response=await fetch(`${config.baseUrl}/api/socials/${connectionId}/telegram/credential`,{method:'POST',headers:{authorization:`Bearer ${config.token}`,'content-type':'application/json'},body:JSON.stringify({token}),redirect:'error',signal:AbortSignal.timeout(30000)});
 token='';
 assert.equal(response.status,200,'Credential save did not return success; inspect connection before another attempt');
 const saved=ResourceSchema.parse(await response.json());
 assert.equal(saved.enabled,false);
 assert.ok(saved.config.accountId);
 assert.ok(saved.config.credentialRef);
 const report={connectionId:saved.id,accountId:saved.config.accountId,revision:saved.revision,enabled:saved.enabled,credentialSaved:true,username:'nexora_anywhere_bot',threadId:'a256c425-fa7b-4263-883b-fb436093b332'};
 await writeFile(`${workspace}/state/telegram-setup-20261016.json`,JSON.stringify(report,null,2),{mode:0o600});
 console.log(JSON.stringify(report));
} catch {
 console.error('Telegram credential setup stopped. Inspect connection state before retrying; credential and request details are suppressed.');
 process.exitCode=1;
}
