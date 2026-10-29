import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const values={};
for(const line of (await readFile(resolve(root,'private/core.env'),'utf8')).split('\n')){
 if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');values[line.slice(0,i)]=line.slice(i+1).replace(/\r$/,'');
}
const agent=resolve(root,'pi-agent');await mkdir(resolve(agent,'extensions'),{recursive:true,mode:0o700});
const model={id:values.MAGPIE_MODEL,name:values.MAGPIE_MODEL,api:'openai-completions',reasoning:false,input:['text'],contextWindow:128000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const providers={providers:{magpie:{baseUrl:values.MAGPIE_API_URL,api:'openai-completions',apiKey:values.MAGPIE_API_KEY,authHeader:true,models:[model]}}};
await writeFile(resolve(agent,'models.json'),JSON.stringify(providers),{mode:0o600});
await writeFile(resolve(agent,'settings.json'),JSON.stringify({defaultProvider:'magpie',defaultModel:values.MAGPIE_MODEL,defaultThinkingLevel:'off',retry:{enabled:false,maxRetries:0,provider:{maxRetries:0}},enableAnalytics:false,enableInstallTelemetry:false}),{mode:0o600});
await copyFile('/root/.pi/agent/extensions/herdr-agent-state.ts',resolve(agent,'extensions/herdr-agent-state.ts'));
const shell=`#!/usr/bin/env bash\nset -euo pipefail\nexport PATH='${root}/bin':"$PATH"\nexport PI_CODING_AGENT_DIR='${agent}'\nexport ANYWHERE_CONFIG='${root}/private/remote-pi-client.json'\nexport ANYWHERE_PI_CONFIG='${root}/private/remote-pi-binding.json'\nexec '${root}/bin/node' '${root}/runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js' --provider magpie --model '${values.MAGPIE_MODEL}' --extension '${root}/current/extensions/anywhere.ts' "$@"\n`;
await writeFile(resolve(root,'bin/pi'),shell,{mode:0o755});
console.log('Native Pi uses the existing Magpie provider and protected core memory grant.');
