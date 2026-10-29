import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const herdr=(...args)=>JSON.parse(execFileSync(`${root}/bin/herdr`,['--session','anywhere',...args],{encoding:'utf8'})).result;
const pane=(await readFile(`${root}/state/core-pane`,'utf8')).trim();
const core=()=>herdr('pane','process-info','--pane',pane).process_info.foreground_processes.find(p=>p.argv[1]?.endsWith('/dist/interfaces/server.js'))?.pid;
const session=()=>herdr('agent','get','anywhere-pi').agent.agent_session.value;
const health=async()=>{
  try{const r=await fetch('http://127.0.0.1:4875/api/health',{signal:AbortSignal.timeout(3000)});const h=await r.json();return r.ok&&['database','agent','archive','embeddings'].every(k=>h[k]==='ready')?h:undefined;}catch{return undefined;}
};
async function ready(previousPid){
  const deadline=Date.now()+90000;
  while(Date.now()<deadline){
    try{const pid=core();const h=await health();const agent=herdr('agent','get','anywhere-pi').agent;if(pid&&pid!==previousPid&&h&&agent.interactive_ready&&['idle','done'].includes(agent.agent_status))return{pid,health:h,piSession:agent.agent_session.value};}catch{}
    await delay(1000);
  }
  throw new Error('Native recovery did not reach a healthy core and resumed Pi; inspect before another restart');
}
const originalSession=session();
const initialPid=core();assert.ok(initialPid);assert.ok(await health());
process.kill(initialPid,'SIGTERM');
const afterCoreExit=await ready(initialPid);assert.equal(afterCoreExit.piSession,originalSession);
execFileSync('systemctl',['restart','anywhere-herdr.service'],{timeout:100000});
const afterHerdrRestart=await ready(afterCoreExit.pid);assert.equal(afterHerdrRestart.piSession,originalSession);
const service=execFileSync('systemctl',['show','anywhere-herdr.service','-p','ActiveState','-p','UnitFileState','-p','MainPID'],{encoding:'utf8'});
assert.match(service,/ActiveState=active/);assert.match(service,/UnitFileState=enabled/);
console.log(JSON.stringify({initialPid,afterCoreExit,afterHerdrRestart,service,rebootPerformed:false}));
