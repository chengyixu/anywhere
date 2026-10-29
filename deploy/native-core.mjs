import {readFile,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';

// Native Herdr launch, using the same protected raw environment as the prior release.
const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const env={...process.env};
for(const line of (await readFile(resolve(root,'private/core.env'),'utf8')).split('\n')){
 if(!line||line.startsWith('#'))continue;
 const index=line.indexOf('=');
 if(index<1||!/^\w+$/.test(line.slice(0,index)))throw new Error('Invalid raw environment entry');
 env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');
}
Object.assign(env,{
 PATH:`${root}/bin:${env.PATH??'/usr/local/bin:/usr/bin:/bin'}`,
 ANYWHERE_HOST:'127.0.0.1',ANYWHERE_PORT:'4875',
 ANYWHERE_STATE_DIR:resolve(root,'state'),ANYWHERE_WEB_ROOT:resolve(root,'current/web/dist'),
 ANYWHERE_PI_AGENT_DIR:resolve(root,'pi-agent'),ANYWHERE_WHISPER_PATH:resolve(root,'bin/whisper-cli'),ANYWHERE_TESSDATA_PATH:'/usr/share/tesseract-ocr/5/tessdata',
});
for(const [key,value] of Object.entries(env)){
 if(key.startsWith('ANYWHERE_')&&typeof value==='string'&&value.startsWith('/models/'))env[key]=resolve(root,'models',value.slice('/models/'.length));
}
const child=spawn(resolve(root,'bin/node'),[await realpath(resolve(root,'current/dist/interfaces/server.js'))],{cwd:resolve(root,'current'),env,stdio:'inherit'});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));
child.once('error',()=>{console.error('Anywhere native process failed to start');process.exitCode=1;});
child.once('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);});
