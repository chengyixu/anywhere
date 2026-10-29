import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {Pool} from 'pg';
import {serve} from '@hono/node-server';
import {PostgresStore,migrate} from '../src/infrastructure/postgres/store.js';
import {AnywhereService} from '../src/application/service.js';
import {TerminalBroker} from '../src/application/terminals.js';
import {createApp} from '../src/interfaces/app.js';
import {AnywhereClient} from '../src/client/index.js';
import {runTerminalConnector} from '../src/cli/terminal.js';
import type {Principal} from '../src/contracts/index.js';

const env=process.env;
const enabled=!!env.ANYWHERE_LIVE_TERMINAL_BINARY&&!!env.ANYWHERE_LIVE_TERMINAL_SOCKET&&!!env.ANYWHERE_LIVE_TERMINAL_TARGET;
test('real disposable Herdr terminal traverses authenticated HTTP relay for observe, control, resize and release',{skip:!enabled,timeout:30000},async()=>{
 assert.equal(env.HERDR_ENV,'1');assert.ok(env.ANYWHERE_TEST_DATABASE_URL,'isolated database required');
 const schema=`live_terminal_${randomUUID().replaceAll('-','')}`,pool=new Pool({connectionString:env.ANYWHERE_TEST_DATABASE_URL});
 const p:Principal={ownerId:'live-owner',subjectId:'viewer',admin:true,projectIds:[]};
 const hash=(v:string)=>createHash('sha256').update(v).digest('hex');const viewerKey=randomUUID(),sourceKey=randomUUID();
 let server:ReturnType<typeof serve>|undefined;const controller=new AbortController();let connector:Promise<unknown>|undefined;let broker:TerminalBroker|undefined;
 try{
  await migrate(pool,{schema});const store=new PostgresStore(pool,{schema});await store.bootstrapToken(p,hash(viewerKey),'Live terminal verification');
  const project=await store.createResource(p,{kind:'project',name:'Disposable live terminal verification',enabled:true,config:{},capabilities:[]});
  const thread=await store.createResource(p,{kind:'thread',name:'Native frames',parentId:project.id,enabled:true,config:{},capabilities:[]});
  const device=await store.createResource(p,{kind:'device',name:'Disposable machine',enabled:true,config:{},capabilities:[]});
  const source=await store.createResource(p,{kind:'source',name:'Disposable Herdr source',parentId:device.id,enabled:true,config:{projectId:project.id,nativeTargetId:'selected'},capabilities:['terminal.observe','terminal.control']});
  await store.issueScopedToken(p,{ownerId:p.ownerId,subjectId:source.id,admin:false,projectIds:[project.id]},hash(sourceKey),'Live connector');
  broker=new TerminalBroker(store);const service=new AnywhereService({store});server=serve({hostname:'127.0.0.1',port:0,fetch:createApp({store,service,terminals:broker}).fetch});
  if(!server.listening)await new Promise<void>(r=>server!.once('listening',r));const address=server.address();assert.ok(address&&typeof address!=='string');const baseUrl=`http://127.0.0.1:${address.port}`;
  const viewer=new AnywhereClient({baseUrl,token:viewerKey});const machine=new AnywhereClient({baseUrl,token:sourceKey});
  connector=runTerminalConnector(machine,{sourceId:source.id,binary:env.ANYWHERE_LIVE_TERMINAL_BINARY!,targets:[{id:'selected',agentId:env.ANYWHERE_LIVE_TERMINAL_TARGET!}],env:{HERDR_SOCKET_PATH:env.ANYWHERE_LIVE_TERMINAL_SOCKET!},timeoutMs:8000},{pollMs:100,signal:controller.signal});
  const errors:unknown[]=[];void connector.catch(e=>errors.push(e));
  const wait=async(id:string,predicate:(text:string,state:string)=>boolean)=>{let after=0,text='';for(let i=0;i<80;i++){if(errors.length)throw errors[0];const page=await viewer.terminalPage(id,after);for(const f of page.frames){text+=Buffer.from(f.bytes,'base64').toString('utf8');after=f.seq;}if(predicate(text,page.session.state))return{text,page};if(['closed','unknown'].includes(page.session.state))throw new Error(`Terminal unexpectedly ${page.session.state}: ${page.session.error}`);await new Promise(r=>setTimeout(r,100));}throw new Error('Live terminal did not reach expected evidence');};
  const observe=await viewer.openTerminal({requestId:'observe',projectId:project.id,threadId:thread.id,targetId:source.id,mode:'observe'});
  const observed=await wait(observe.id,(text,state)=>state==='active'&&text.includes('ANYWHERE_TERMINAL_CONTROL_READY'));assert.ok(observed.page.frames.length||observed.text.length);
  await assert.rejects(viewer.terminalInput(observe.id,{commandId:'denied',text:'should never reach terminal'}),e=>e instanceof Error&&'code'in e&&e.code==='TERMINAL_CONTROL_REQUIRED');await viewer.closeTerminal(observe.id);
  await new Promise(r=>setTimeout(r,300));
  const control=await viewer.openTerminal({requestId:'control',projectId:project.id,threadId:thread.id,targetId:source.id,mode:'control'});await wait(control.id,(_text,state)=>state==='active');
  const marker='ANYWHERE_RELAY_INPUT_'+randomUUID().replaceAll('-','').slice(0,8);
  await viewer.terminalInput(control.id,{commandId:'once',text:`printf "${marker}\\n"\r`});
  const output=await wait(control.id,text=>text.includes(marker));assert.ok(output.text.includes(marker));
  await viewer.terminalInput(control.id,{commandId:'resize',cols:90,rows:25});
  for(let i=0;i<30;i++){const page=await viewer.terminalPage(control.id,0);if(page.session.cols===90&&page.session.rows===25)break;if(i===29)assert.fail('Real resize not reflected');await new Promise(r=>setTimeout(r,100));}
  assert.equal((await viewer.closeTerminal(control.id)).state,'closed');
  controller.abort();await connector;assert.deepEqual(errors,[]);
 }finally{
  controller.abort();await connector?.catch(()=>{});broker?.stop();if(server){if('closeAllConnections'in server)server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));}
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();
 }
});
