import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RuntimeTask } from '../../contracts/index.js';

const task: RuntimeTask = { id: 'task', runId: 'run', targetId: 'registered', input: 'literal $(touch forbidden); "quotes"\nnext', mode: 'work' };

test('Herdr invokes only registered native targets with literal argv and wait completion evidence', async () => {
  const { HerdrRuntime } = await import('./herdr.js');
  const root = await mkdtemp(resolve('src/infrastructure/runtime/.test-herdr-'));
  const binary = join(root, 'herdr.cjs'), log = join(root, 'args.json');
  await writeFile(binary, `#!${process.execPath}\nconst fs=require('node:fs'); const args=process.argv.slice(2); fs.writeFileSync(process.env.LOG,JSON.stringify({args,cwd:process.cwd(),ambient:process.env.ANYWHERE_PRIVATE})); console.log(JSON.stringify({id:'cli:agent:prompt',result:{agent:{terminal_id:'native-id',agent_status:process.env.STATUS||'done',completion_seq:7}}}));\n`); await chmod(binary, 0o700);
  process.env.ANYWHERE_PRIVATE = 'must-not-inherit';
  try {
    const runtime = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-id', cwd: root }], timeoutMs: 5000, env: { LOG: log } });
    const result = await runtime.execute(task);
    assert.equal(result.state, 'completed'); assert.ok(result.output.includes('completion_seq'));
    const seen = JSON.parse(await readFile(log, 'utf8'));
    assert.deepEqual(seen.args, ['agent', 'prompt', 'native-id', task.input, '--wait', '--timeout', '5000']);
    assert.equal(seen.cwd, root); assert.equal(seen.ambient, undefined);
    await assert.rejects(runtime.execute({ ...task, targetId: 'other' }), { code: 'runtime_target_unregistered' });
    const ack = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-id', cwd: root }], env: { LOG: log, STATUS: 'working' } });
    assert.equal((await ack.execute(task)).state, 'unknown');
    const blocked = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-id' }], env: { LOG: log, STATUS: 'blocked' } });
    assert.equal((await blocked.execute(task)).state, 'failed');
    await writeFile(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{agent:{terminal_id:'terminal-uuid',pane_id:'pane-uuid',name:'native-role',agent_status:'done',completion_seq:7}}}));\n`);
    for (const agentId of ['native-role', 'pane-uuid', 'native-role@pane-uuid']) {
      const named = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId }] });
      assert.equal((await named.execute({ ...task, id: agentId })).state, 'completed');
    }
  } finally { delete process.env.ANYWHERE_PRIVATE; await rm(root, { recursive: true, force: true }); }
});

test('Herdr timeout, malformed response and duplicate unknown outcome never resubmit a command', async () => {
  const { HerdrRuntime } = await import('./herdr.js');
  const root = await mkdtemp(resolve('src/infrastructure/runtime/.test-herdr-')); const binary = join(root, 'herdr.cjs'), log = join(root, 'calls');
  await writeFile(binary, `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(process.env.LOG,'call\\n'); console.log(JSON.stringify({id:'cli:agent:prompt',error:{code:'timeout',message:'wait timeout'}}));process.exitCode=1;\n`); await chmod(binary, 0o700);
  try {
    const runtime = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-id' }], env: { LOG: log } });
    assert.equal((await runtime.execute(task)).state, 'unknown');
    assert.equal((await runtime.execute(task)).state, 'unknown');
    assert.equal(await readFile(log, 'utf8'), 'call\n');
    await writeFile(binary, `#!${process.execPath}\nconsole.log('not JSON');\n`);
    const malformed = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-id' }] });
    assert.equal((await malformed.execute({ ...task, id: 'new-task' })).state, 'unknown');
    await writeFile(binary, `#!${process.execPath}\nconsole.error(JSON.stringify({error:{code:'agent_not_running',message:'agent released while waiting'}})); process.exitCode=1;\n`);
    const released = new HerdrRuntime({ binary, sourceId: 'source', targets: [{ id: 'registered', agentId: 'native-id' }] });
    assert.equal((await released.execute({ ...task, id: 'released-task' })).state, 'unknown');
  } finally { await rm(root, { recursive: true, force: true }); }
});
