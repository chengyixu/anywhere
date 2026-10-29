import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectorConfigSchema, type ConnectorConfig } from '../../contracts/connector.js';
import type { RuntimeTask } from '../../contracts/index.js';
import { HerdrRuntime } from './herdr.js';

const task: RuntimeTask = { id: 'task', runId: 'run', targetId: 'registered', input: 'literal $(touch forbidden); "quotes"\nnext', mode: 'work' };
const session = { source: 'hook', agent: 'pi', kind: 'id', value: 'native-session' };
const agent = {
  terminal_id: 'terminal-id', pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t1', name: 'native-role',
  agent: 'pi', agent_status: 'idle', completion_seq: 7, agent_session: session,
  focused: false, revision: 10, interactive_ready: true, launch_pending: false,
  cwd: null, foreground_cwd: null, display_agent: null, terminal_title: null, terminal_title_stripped: null, title: null,
};
const info = (overrides: Record<string, unknown> = {}) => ({ id: 'cli:agent:get', result: { type: 'agent_info', agent: { ...agent, ...overrides } } });
const completed = (overrides: Record<string, unknown> = {}) => ({ id: 'cli:agent:prompt', result: { type: 'agent_prompted', agent: { ...agent, agent_status: 'done', completion_seq: 8, ...overrides } } });
const observation = 'Investigation complete. The selected project has no failing checks.\nNext action: review the diff.';
type Reply = { value?: unknown; raw?: string; bytes?: number[]; stderr?: boolean; code?: number; hang?: boolean };
type Calls = Array<{ args: string[]; cwd: string; managed: string; socket: string; ambient?: string }>;

async function withFixture(replies: Partial<Record<'get' | 'prompt' | 'read' | 'confirm', Reply>>, action: (fixture: {
  config: ConnectorConfig; calls: () => Promise<Calls>;
}) => Promise<void>) {
  const root = await mkdtemp(fileURLToPath(new URL('.test-herdr-', import.meta.url)));
  const binary = join(root, 'herdr.cjs'), log = join(root, 'calls.jsonl'), data = join(root, 'fixture.json');
  // Only the CLI process boundary is replaced; no real Herdr socket or pane is opened.
  await writeFile(binary, `#!${process.execPath}
const fs=require('node:fs'); const args=process.argv.slice(2);
const confirming=args[1]==='get'&&fs.existsSync(process.env.LOG);
fs.appendFileSync(process.env.LOG,JSON.stringify({args,cwd:process.cwd(),managed:process.env.HERDR_ENV,socket:process.env.HERDR_SOCKET_PATH,ambient:process.env.ANYWHERE_PRIVATE})+'\\n');
const reply=JSON.parse(fs.readFileSync(process.env.FIXTURE,'utf8'))[confirming?'confirm':args[1]];
if(!reply){process.exitCode=2;}else if(reply.hang){setInterval(()=>{},1000);}else{const out=reply.bytes?Buffer.from(reply.bytes):reply.raw===undefined?JSON.stringify(reply.value):reply.raw;(reply.stderr?process.stderr:process.stdout).write(out);process.exitCode=reply.code||0;}
`, { mode: 0o700 });
  const prompt = replies.prompt?.value as { result?: { agent?: unknown } } | undefined;
  await writeFile(data, JSON.stringify({ get: { value: info() }, prompt: { value: completed() }, read: { raw: observation }, confirm: { value: { result: { type: 'agent_info', agent: prompt?.result?.agent ?? completed().result.agent } } }, ...replies }));
  const config: ConnectorConfig = { binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-role', cwd: root }], timeoutMs: 5000, env: { LOG: log, FIXTURE: data, HERDR_SOCKET_PATH: join(root, 'herdr.sock') } };
  try { await action({ config, calls: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('Herdr preflights a selected target and returns bounded terminal text with literal argv and private env', async () => {
  const previous = process.env.ANYWHERE_PRIVATE; process.env.ANYWHERE_PRIVATE = 'must-not-inherit';
  try {
    await withFixture({}, async ({ config, calls }) => {
      const runtime = new HerdrRuntime({ ...config, env: { ...config.env, HERDR_ENV: '0' } });
      const [result, duplicate] = await Promise.all([runtime.execute(task), runtime.execute(task)]);
      assert.deepEqual(result, duplicate);
      assert.equal(result.state, 'completed');
      assert.match(result.output, /terminal observation/i);
      assert.match(result.output, /not guaranteed.*exact native final message/i);
      assert.match(result.output, /Investigation complete\./);
      assert.match(result.output, /Next action: review the diff\./);
      assert.doesNotMatch(result.output, /completion_seq|terminal_id/);
      const seen = await calls();
      assert.deepEqual(seen.map(call => call.args), [
        ['agent', 'get', 'native-role'],
        ['agent', 'prompt', 'w1:p2', task.input, '--wait', '--timeout', '5000'],
        ['agent', 'read', 'w1:p2', '--source', 'recent-unwrapped', '--lines', '120'],
        ['agent', 'get', 'w1:p2'],
      ]);
      for (const call of seen) {
        assert.equal(call.cwd, config.targets[0]?.cwd); assert.equal(call.ambient, undefined);
        assert.equal(call.managed, '1'); assert.equal(call.socket, config.env?.HERDR_SOCKET_PATH);
      }
      await assert.rejects(runtime.execute({ ...task, targetId: 'other' }), { code: 'runtime_target_unregistered' });
      assert.equal((await calls()).length, 4);
    });
  } finally { if (previous === undefined) delete process.env.ANYWHERE_PRIVATE; else process.env.ANYWHERE_PRIVATE = previous; }
});

test('canonical connector target accepts an optional expected terminal identity and rejects invalid values', () => {
  const config = { sourceId: 'source', binary: '/local/herdr', targets: [{ id: 'selected', agentId: 'w1:p2', expectedTerminalId: 'terminal-id' }] };
  assert.deepEqual(ConnectorConfigSchema.parse(config), config);
  for (const expectedTerminalId of ['', null, 42]) assert.equal(ConnectorConfigSchema.safeParse({ ...config, targets: [{ ...config.targets[0], expectedTerminalId }] }).success, false);
});

test('Herdr consumes canonical connector validation and requires an explicit absolute socket', () => {
  const config = { sourceId: 'source', binary: '/local/herdr', targets: [{ id: 'selected', agentId: 'w1:p2' }] };
  for (const socket of [undefined, '', 'relative.sock', '/invalid\0socket']) {
    assert.throws(() => new HerdrRuntime({ ...config, env: socket === undefined ? {} : { HERDR_SOCKET_PATH: socket } }), { code: 'runtime_unconfigured' });
  }
  const env = { HERDR_SOCKET_PATH: '/local/herdr.sock' };
  assert.throws(() => new HerdrRuntime({ ...config, env, timeoutMs: 300001 }), { code: 'runtime_unconfigured' });
});

for (const [status, state] of [['working', 'failed'], ['blocked', 'failed'], ['unknown', 'unknown']] as const) {
  test(`Herdr rejects ${status} preflight before sending input and never repeats the attempt`, async () => {
    await withFixture({ get: { value: info({ agent_status: status }) } }, async ({ config, calls }) => {
      const runtime = new HerdrRuntime(config); const result = await runtime.execute(task);
      assert.equal(result.state, state); assert.equal(result.output, ''); assert.match(result.error!, /before|not sent/i);
      assert.deepEqual(await runtime.execute(task), result);
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get']);
    });
  });
}

for (const overrides of [{ interactive_ready: false }, { launch_pending: true }]) {
  test(`Herdr refuses a target that is not ready: ${JSON.stringify(overrides)}`, async () => {
    await withFixture({ get: { value: info(overrides) } }, async ({ config, calls }) => {
      assert.equal((await new HerdrRuntime(config).execute(task)).state, 'failed');
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get']);
    });
  });
}

test('Herdr verifies the configured pane or name and optional expected terminal before prompting', async () => {
  for (const [agentId, expectedTerminalId] of [['unselected-role', undefined], ['w1:p9', undefined], ['terminal-id', undefined], ['wrong-role@w1:p2', undefined], ['native-role@w1:p9', undefined],['native-role', 'replaced-terminal']]) {
    await withFixture({}, async ({ config, calls }) => {
      const result = await new HerdrRuntime({ ...config, targets: [{ id: 'registered', agentId: agentId!, ...(expectedTerminalId ? { expectedTerminalId } : {}) }] }).execute(task);
      assert.equal(result.state, 'failed'); assert.match(result.error!, /target|terminal|identity/i);
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get']);
    });
  }
});

test('Herdr accepts a qualified replica only when both role and pane match preflight', async () => {
  await withFixture({}, async ({config,calls}) => {
    const runtime=new HerdrRuntime({...config,targets:[{id:'registered',agentId:'native-role@w1:p2'}]});
    assert.equal((await runtime.execute(task)).state,'completed');
    assert.equal((await calls())[1]?.args[2],'w1:p2');
  });
});

test('Herdr accepts nullable and omitted optional native fields and a new first completion', async () => {
  for (const omit of [false, true]) {
    const before = { ...agent, name: null, agent_session: null, completion_seq: null } as Record<string, unknown>;
    if (omit) { delete before.name; delete before.agent_session; delete before.completion_seq; }
    await withFixture({ get: { value: { result: { type: 'agent_info', agent: before } } }, prompt: { value: completed({ name: null, agent_session: null, completion_seq: 1, agent_status: 'idle' }) } }, async ({ config }) => {
      const runtime = new HerdrRuntime({ ...config, targets: [{ id: 'registered', agentId: 'w1:p2', expectedTerminalId: 'terminal-id' }] });
      assert.equal((await runtime.execute(task)).state, 'completed');
    });
  }
});

for (const overrides of [
  { completion_seq: 7 }, { completion_seq: 6 }, { completion_seq: null }, { completion_seq: undefined },
  { agent_status: 'idle', completion_seq: 7 }, { agent_status: 'working' }, { agent_status: 'unknown' },
]) {
  test(`Herdr requires a settled new completion beyond preflight: ${JSON.stringify(overrides)}`, async () => {
    await withFixture({ prompt: { value: completed(overrides) } }, async ({ config, calls }) => {
      const runtime = new HerdrRuntime(config); const result = await runtime.execute(task);
      assert.equal(result.state, 'unknown'); assert.equal(result.output, '');
      assert.deepEqual(await runtime.execute(task), result);
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt']);
    });
  });
}

for (const overrides of [
  { terminal_id: 'replacement-terminal' }, { pane_id: 'w1:p3' },
  { agent_session: { ...session, value: 'replacement-session' } }, { agent_session: null }, { agent_session: undefined },
]) {
  test(`Herdr preserves terminal and reported native session identity: ${JSON.stringify(overrides)}`, async () => {
    await withFixture({ prompt: { value: completed(overrides) } }, async ({ config, calls }) => {
      const result = await new HerdrRuntime(config).execute(task);
      assert.equal(result.state, 'unknown'); assert.equal(result.output, ''); assert.match(result.error!, /identity|target|session/i);
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt']);
    });
  });
}

test('Herdr reports blocked completion without pretending the work completed', async () => {
  await withFixture({ prompt: { value: completed({ agent_status: 'blocked' }) } }, async ({ config, calls }) => {
    const result = await new HerdrRuntime(config).execute(task);
    assert.equal(result.state, 'failed'); assert.match(result.error!, /intervention/i); assert.equal(result.output, '');
    assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt']);
  });
});

for (const phase of ['get', 'prompt', 'confirm'] as const) {
  for (const reply of [
    { raw: 'not JSON' }, { value: { result: {} } },
    { value: { error: { code: 'timeout', message: 'wait timed out' } }, stderr: true, code: 1 },
    { value: { error: { code: 'agent_not_running', message: 'agent released' } }, stderr: true, code: 1 },
  ] satisfies Reply[]) {
    test(`Herdr never repeats unknown ${phase} outcomes: ${JSON.stringify(reply)}`, async () => {
      await withFixture({ [phase]: reply }, async ({ config, calls }) => {
        const runtime = new HerdrRuntime(config); const result = await runtime.execute(task);
        assert.equal(result.state, 'unknown'); assert.equal(result.output, '');
        assert.deepEqual(await runtime.execute(task), result);
        assert.deepEqual((await calls()).map(call => call.args[1]), phase === 'get' ? ['get'] : phase === 'prompt' ? ['get', 'prompt'] : ['get', 'prompt', 'read', 'get']);
        if (phase === 'confirm') assert.match(result.error!, /completion.*verified|completed/i);
      });
    });
  }
}

test('Herdr subprocess timeout never repeats a submitted prompt', async () => {
  await withFixture({ prompt: { hang: true } }, async ({ config, calls }) => {
    const runtime = new HerdrRuntime({ ...config, timeoutMs: 100 }); const result = await runtime.execute(task);
    assert.equal(result.state, 'unknown'); assert.match(result.error!, /not.*resubmit|not.*repeat/i);
    assert.deepEqual(await runtime.execute(task), result);
    assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt']);
  });
});

for (const reply of [
  { raw: '' }, { raw: '   \n' }, { bytes: [0xc3, 0x28] },
  { raw: observation, code: 1 }, { raw: observation, stderr: true },
  { value: { error: { code: 'timeout', message: 'read timed out' } }, stderr: true, code: 1 },
  { value: { error: { code: 'agent_not_running', message: 'agent released' } }, stderr: true, code: 1 },
] satisfies Reply[]) {
  test(`Herdr refuses an unsuccessful or invalid plaintext observation: ${JSON.stringify(reply)}`, async () => {
    await withFixture({ read: reply }, async ({ config, calls }) => {
      const runtime = new HerdrRuntime(config); const result = await runtime.execute(task);
      assert.equal(result.state, 'unknown'); assert.equal(result.output, ''); assert.match(result.error!, /completion.*verified|completed/i);
      assert.deepEqual(await runtime.execute(task), result);
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt', 'read']);
    });
  });
}

for (const overrides of [
  { terminal_id: 'replacement-terminal' }, { pane_id: 'w1:p3' }, { tab_id: 'w1:t2' }, { workspace_id: 'w2' },
  { agent_session: { ...session, value: 'replacement-session' } }, { agent_session: null }, { agent_session: undefined },
  { completion_seq: 7 }, { completion_seq: 9 }, { completion_seq: null }, { completion_seq: undefined },
  { agent_status: 'working' }, { agent_status: 'blocked' }, { agent_status: 'unknown' },
]) {
  test(`Herdr discards observation if the completed agent changes during read: ${JSON.stringify(overrides)}`, async () => {
    await withFixture({ confirm: { value: info({ agent_status: 'done', completion_seq: 8, ...overrides }) } }, async ({ config, calls }) => {
      const runtime = new HerdrRuntime(config); const result = await runtime.execute(task);
      assert.equal(result.state, 'unknown'); assert.equal(result.output, ''); assert.match(result.error!, /completion.*verified|completed/i);
      assert.deepEqual(await runtime.execute(task), result);
      assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt', 'read', 'get']);
    });
  });
}

test('Herdr accepts a previously done target and validates a new idle completion through agent_info', async () => {
  await withFixture({ get: { value: { ...info({ agent_status: 'done' }), error: null } }, prompt: { value: { result: { type: 'agent_info', agent: { ...agent, agent_status: 'idle', completion_seq: 8 } } } } }, async ({ config }) => {
    const result = await new HerdrRuntime(config).execute(task);
    assert.equal(result.state, 'completed'); assert.match(result.output, /Investigation complete\./);
  });
});

test('Herdr preserves UTF8 plaintext, including JSON-shaped terminal content, as a bounded observation', async () => {
  for (const raw of ['调查完成。\nNext action: review the diff.\n', '{"error":{"code":"not_a_cli_error"}}']) {
    await withFixture({ read: { raw }, confirm: { value: info({ agent_status: 'idle', completion_seq: 8 }) } }, async ({ config }) => {
      const result = await new HerdrRuntime(config).execute(task);
      assert.equal(result.state, 'completed'); assert.match(result.output, /up to 120 lines/i);
      assert.match(result.output, /not guaranteed.*exact native final message/i);
      assert.equal(result.output.slice(result.output.indexOf('\n\n') + 2), raw);
    });
  }
});

test('Herdr bounds terminal read output and never repeats work after observation overflow', async () => {
  await withFixture({ read: { raw: 'x'.repeat(1024 * 1024 + 1) } }, async ({ config, calls }) => {
    const runtime = new HerdrRuntime(config); const result = await runtime.execute(task);
    assert.equal(result.state, 'unknown'); assert.equal(result.output, ''); assert.match(result.error!, /completion.*verified|completed/i);
    assert.deepEqual(await runtime.execute(task), result);
    assert.deepEqual((await calls()).map(call => call.args[1]), ['get', 'prompt', 'read']);
  });
});
