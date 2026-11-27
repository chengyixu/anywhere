import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const exec=promisify(execFile);

test('deployment uses separate secret environments, explicit image pins, private networking and the actual web bundle',async()=>{
 const root=await mkdtemp(join(tmpdir(),'anywhere-deploy-'));
 try{
  const app=join(root,'app.env'),db=join(root,'db.env');
  await writeFile(app,'ANYWHERE_DATABASE_URL=postgresql://anywhere:controlled@database:5432/anywhere\nMAGPIE_API_KEY=controlled-$literal\n',{mode:0o600});
  await writeFile(db,'POSTGRES_PASSWORD=controlled-$literal\n',{mode:0o600});
  const compose=new URL('../../deploy/compose.yaml',import.meta.url).pathname;
  const result=await exec(process.env.ANYWHERE_COMPOSE_BIN??'docker-compose',['-f',compose,'config','--format','json'],{env:{...process.env,ANYWHERE_APP_ENV_FILE:app,ANYWHERE_DATABASE_ENV_FILE:db,ANYWHERE_PLATFORM:'linux/amd64',ANYWHERE_NODE_IMAGE:`node@sha256:${'1'.repeat(64)}`,ANYWHERE_DATABASE_IMAGE:`pgvector/pgvector@sha256:${'2'.repeat(64)}`}});
  const config=JSON.parse(result.stdout),core=config.services.core,database=config.services.database;
  assert.equal(core.environment.ANYWHERE_WEB_ROOT,'/app/web/dist');
  // Compose serializes literal dollars escaped for a later config round trip.
  assert.equal(core.environment.MAGPIE_API_KEY,'controlled-$$literal');assert.equal(database.environment.POSTGRES_PASSWORD,'controlled-$$literal');
  assert.equal(database.environment.MAGPIE_API_KEY,undefined);assert.equal(core.environment.POSTGRES_PASSWORD,undefined);
  assert.equal(database.ports,undefined);assert.equal(core.ports[0].host_ip,'127.0.0.1');
  assert.match(database.image,/@sha256:[0-9a-f]{64}$/);assert.match(core.build.args.NODE_IMAGE,/@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(core.cap_drop,['ALL']);assert.ok(core.healthcheck);assert.equal(core.restart,'unless-stopped');
  assert.ok(core.volumes.every((v:{source:string})=>!v.source.includes('magpie')));
 }finally{await rm(root,{recursive:true,force:true});}
});

test('Herdr default shell ships executable so a restarted session can respawn the core pane',async()=>{
 const repository=new URL('../..',import.meta.url).pathname,shell='deploy/anywhere-shell.sh';
 const {stdout}=await exec('git',['ls-files','--stage',shell],{cwd:repository});
 assert.equal(stdout.split(' ')[0],'100755');
 assert.notEqual((await stat(join(repository,shell))).mode&0o111,0);
});
