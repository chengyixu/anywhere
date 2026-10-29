import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { AnywhereClient } from '../client/index.js';

const stamp = '2026-10-14T00:00:00.000Z';
const task = { id: 'task', runId: 'run', targetId: 'work', mode: 'work', input: 'Harmless controlled request' };
const workspace = { id: 'work', ownerId: 'owner', kind: 'workspace', name: 'Selected workspace', enabled: true, config: { sourceId: 'source', nativeTargetId: 'native-selected' }, capabilities: [], revision: 1, createdAt: stamp, updatedAt: stamp };
const run = { id: 'run', ownerId: 'owner', threadId: 'thread', requestId: 'request', input: task.input, output: 'controlled output', mode: 'work', targetId: 'work', state: 'completed', createdAt: stamp, updatedAt: stamp };
const config = { sourceId: 'source', binary: '/usr/bin/true', targets: [{ id: 'native-selected', agentId: 'controlled-agent' }] };
async function withApi(options: { subjectId?: string; task?: unknown; failComplete?: boolean; workspace?: unknown; beforeResources?: () => Promise<void> }, action: (client: AnywhereClient, calls: Array<{ path: string; body: any }>, baseUrl: string) => Promise<void>) {
  const calls: Array<{ path: string; body: any }> = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined; calls.push({ path: req.url!, body });
    assert.equal(req.headers.authorization, 'Bearer connector-token');
    if (req.url === '/api/resources') await options.beforeResources?.();
    const completing = req.url?.endsWith('/complete');
    const value = req.url === '/api/me' ? { ownerId: 'owner', subjectId: options.subjectId ?? 'source', admin: false } : req.url === '/api/resources' ? [options.workspace ?? workspace] : completing ? options.failComplete ? { error: { code: 'unavailable', message: 'Outcome unknown' } } : run : options.task === undefined ? task : options.task;
    res.writeHead(completing && options.failComplete ? 503 : 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try { await action(new AnywhereClient({ baseUrl, token: 'connector-token' }), calls, baseUrl); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test('native connector rejects missing socket before claiming any durable task', async () => {
  const {runConnector}=await import('./connector.js');
  await withApi({},async(client,calls)=>{
    await assert.rejects(runConnector(client,config,{once:true}),{code:'runtime_unconfigured'});
    assert.equal(calls.some(call=>call.path.endsWith('/claim')),false);
  });
});

test('connector claims outbound work only for its source identity and completes once through the runtime contract', async () => {
  const modulePath = './connector.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.runConnector, 'function', 'runtime connector exists');
  await withApi({}, async (client, calls) => {
    const executed: unknown[] = [];
    const result = await module.runConnector(client, config, { once: true, runtime: { execute: async (received: unknown) => { executed.push(received); return { state: 'completed', output: 'controlled output' }; } } });
    assert.deepEqual(executed, [{ ...task, targetId: 'native-selected' }]); assert.deepEqual(result, { claimed: 1, completed: 1 });
    assert.deepEqual(calls.map(call => call.path), ['/api/me', '/api/runtime/source/claim', '/api/resources', '/api/runtime/source/tasks/task/complete']);
    assert.deepEqual(calls[3]?.body, { state: 'completed', output: 'controlled output' });
  });
});

test('connector abort during resource lookup completes the claimed task without dispatch or retry', async () => {
  const { runConnector } = await import('./connector.js');
  const controller = new AbortController();
  let notifyLookup!: () => void; let releaseLookup!: () => void;
  const lookupStarted = new Promise<void>(resolve => { notifyLookup = resolve; });
  const lookupReleased = new Promise<void>(resolve => { releaseLookup = resolve; });
  let executions = 0;
  await withApi({ beforeResources: async () => { notifyLookup(); await lookupReleased; } }, async (client, calls) => {
    const pending = runConnector(client, config, {
      signal: controller.signal,
      runtime: { execute: async () => { executions++; return { state: 'completed', output: 'dispatched after abort' }; } },
    });
    await lookupStarted;
    controller.abort();
    releaseLookup();
    const result = await pending;
    assert.equal(executions, 0, 'aborted work must never reach native execution');
    assert.deepEqual(result, { claimed: 1, completed: 1 });
    assert.deepEqual(calls.map(call => call.path), ['/api/me', '/api/runtime/source/claim', '/api/resources', '/api/runtime/source/tasks/task/complete']);
    assert.equal(calls[3]?.body.state, 'failed');
    assert.equal(calls[3]?.body.output, '');
    assert.match(calls[3]?.body.error, /abort|cancel/i);
    assert.match(calls[3]?.body.error, /before|not dispatched/i);
  });
});

test('connector rejects source identity mismatch, unregistered targets and server shell fields', async () => {
  const modulePath = './connector.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.runConnector, 'function');
  let executions = 0; const runtime = { execute: async () => { executions++; return { state: 'completed', output: '' }; } };
  await withApi({ subjectId: 'other-source' }, async (client, calls) => {
    await assert.rejects(module.runConnector(client, config, { once: true, runtime }), /source identity/i); assert.deepEqual(calls.map(call => call.path), ['/api/me']);
  });
  await withApi({ task: { ...task, targetId: 'unregistered' } }, async (client, calls) => {
    await module.runConnector(client, config, { once: true, runtime }); assert.equal(calls[3]?.body.state, 'failed'); assert.match(calls[3]?.body.error, /target/i);
  });
  await withApi({ task: { ...task, command: 'touch /never-run' } }, async (client, calls) => {
    await assert.rejects(module.runConnector(client, config, { once: true, runtime }), /invalid contract response/i); assert.equal(calls.length, 2);
  });
  for (const invalidWorkspace of [{ ...workspace, ownerId: 'foreign-owner' }, { ...workspace, enabled: false }, { ...workspace, config: { ...workspace.config, sourceId: 'other-source' } }, { ...workspace, config: { ...workspace.config, nativeTargetId: 'unselected-native' } }]) {
    await withApi({ workspace: invalidWorkspace }, async (client, calls) => {
      await module.runConnector(client, config, { once: true, runtime }); assert.equal(calls[3]?.body.state, 'failed');
    });
  }
  assert.equal(executions, 0);
});

test('connector leaves an empty queue untouched and never reexecutes a repeated task while polling', async () => {
  const modulePath = './connector.js'; const module = await import(modulePath);
  let executions = 0;
  const runtime = { execute: async () => { executions++; return { state: 'completed' as const, output: 'controlled output' }; } };
  await withApi({ task: null }, async (client, calls) => {
    assert.deepEqual(await module.runConnector(client, config, { once: true, runtime }), { claimed: 0, completed: 0 });
    assert.deepEqual(calls.map(call => call.path), ['/api/me', '/api/runtime/source/claim']);
  });
  await withApi({}, async (client, calls) => {
    await assert.rejects(module.runConnector(client, config, { pollMs: 100, runtime }), /not repeated/i);
    assert.equal(calls.filter(call => call.path.endsWith('/complete')).length, 1);
    assert.equal(calls.filter(call => call.path.endsWith('/claim')).length, 2);
  });
  assert.equal(executions, 1);
});

test('connector never repeats execution or completion after an ambiguous failure', async () => {
  const modulePath = './connector.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.runConnector, 'function');
  let executions = 0;
  await withApi({ failComplete: true }, async (client, calls) => {
    await assert.rejects(module.runConnector(client, config, { once: true, runtime: { execute: async () => { executions++; return { state: 'unknown', output: '', error: 'Unknown native outcome' }; } } }));
    assert.equal(calls.filter(call => call.path.endsWith('/complete')).length, 1);
    assert.equal(calls.filter(call => call.path.endsWith('/claim')).length, 1);
  });
  assert.equal(executions, 1);
});

test('actual connector CLI uses the shared Herdr runtime with literal harmless argv and no ambient secrets', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('.test-connector-', import.meta.url)));
  const binary = join(root, 'controlled-herdr.cjs'); const log = join(root, 'argv.json'); const path = join(root, 'connector.json');
  try {
    await writeFile(binary, `#!${process.execPath}\nconst fs=require('node:fs');const argv=process.argv.slice(2);const log=fs.existsSync(process.env.LOG)?JSON.parse(fs.readFileSync(process.env.LOG,'utf8')):[];log.push({argv,ambient:process.env.ANYWHERE_TOKEN});fs.writeFileSync(process.env.LOG,JSON.stringify(log));const agent={terminal_id:'controlled-agent',name:'controlled-agent',pane_id:'controlled-pane',workspace_id:'w1',tab_id:'w1:t1',focused:false,revision:1,agent_status:argv[1]==='get'&&log.length===1?'idle':'done',completion_seq:argv[1]==='get'&&log.length===1?1:2};if(argv[1]==='read')process.stdout.write('Native task completed');else console.log(JSON.stringify({result:{type:'agent_info',agent}}));\n`, { mode: 0o700 });
    await writeFile(path, JSON.stringify({ ...config, binary, timeoutMs: 5000, env: { LOG: log, HERDR_SOCKET_PATH: join(root,'controlled.sock') } }), { mode: 0o600 });
    await withApi({}, async (_client, calls, baseUrl) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'connector', '--connector-config', path, '--once'], {
        cwd: fileURLToPath(new URL('../../', import.meta.url)), env: { PATH: process.env.PATH, ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'connector-token' },
      });
      let stdout = ''; let stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
      const code = await new Promise<number | null>(resolve => child.once('close', resolve));
      assert.equal(code, 0, stderr); assert.equal(stderr, ''); assert.deepEqual(JSON.parse(stdout), { claimed: 1, completed: 1 });
      assert.equal(calls[3]?.body.state, 'completed');
      const value = JSON.parse(await readFile(log, 'utf8'));
      assert.deepEqual(value.map((call:{argv:string[]})=>call.argv), [['agent','get','controlled-agent'],['agent', 'prompt', 'controlled-pane', task.input, '--wait', '--timeout', '5000'],['agent','read','controlled-pane','--source','recent-unwrapped','--lines','120'],['agent','get','controlled-pane']]);
      assert.ok(value.every((call:{ambient?:string})=>call.ambient===undefined));
      assert.match(calls[3]?.body.output,/Native task completed/);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the connector only executes queued tasks: native history discovery is gone from the config and the runtime loop',async()=>{
  const {runConnector,loadConnectorConfig}=await import('./connector.js');
  await withApi({task:null},async(client,calls)=>{
    const runtime={async execute(){assert.fail('Empty queue must not execute native input');}};
    assert.deepEqual(await runConnector(client,config,{once:true,runtime}),{claimed:0,completed:0});
    assert.deepEqual(calls.map(call=>call.path),['/api/me','/api/runtime/source/claim'],'an empty queue triggers no other traffic');
  });
  const root=await mkdtemp(fileURLToPath(new URL('.test-connector-',import.meta.url)));const path=join(root,'connector.json');
  try{
    await writeFile(path,JSON.stringify({...config,memoryDiscovery:true}),{mode:0o600});
    await assert.rejects(loadConnectorConfig(path),'memoryDiscovery is no longer a recognised field');
  }finally{await rm(root,{recursive:true,force:true});}
});

test('connector loads only protected strict local whitelist configuration', async () => {
  const modulePath = './connector.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.loadConnectorConfig, 'function');
  const root = await mkdtemp(fileURLToPath(new URL('.test-connector-', import.meta.url))); const path = join(root, 'connector.json');
  try {
    await writeFile(path, JSON.stringify(config), { mode: 0o600 }); assert.deepEqual(await module.loadConnectorConfig(path), config);
    await chmod(path, 0o644); await assert.rejects(module.loadConnectorConfig(path), /private|permissions/i); await chmod(path, 0o600);
    for (const bad of [{ ...config, shell: 'private-secret' }, { ...config, binary: 'herdr' }, { ...config, targets: [{ id: 'x', agentId: 'agent' }, { id: 'x', agentId: 'other' }] }, { ...config, targets: [{ id: 'x', agentId: 'agent', command: 'private-secret' }] }]) {
      await writeFile(path, JSON.stringify(bad)); await assert.rejects(module.loadConnectorConfig(path), (error: Error) => !error.message.includes('private-secret'));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
