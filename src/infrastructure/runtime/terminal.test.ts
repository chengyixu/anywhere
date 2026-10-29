import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { TERMINAL_LIMITS, type TerminalTask } from '../../contracts/terminal.js';

async function fixture(script: string, action: (binary: string, root: string) => Promise<void>) {
  const root = await mkdtemp(fileURLToPath(new URL('.test-terminal-', import.meta.url)));
  const binary = join(root, 'controlled.cjs');
  await writeFile(binary, `#!${process.execPath}\n${script}`, { mode: 0o700 });
  try { await action(binary, root); } finally { await rm(root, { recursive: true, force: true }); }
}
const task: TerminalTask = { session: { id: 'terminal', sourceId: 'source', projectId: 'project', threadId: 'thread', targetId: 'work', mode: 'control', state: 'opening', cursor: 0, cols: 80, rows: 24 }, nativeTargetId: 'selected', lease: 'lease', after: 0 };
const frame = { type: 'terminal.frame', seq: 7, encoding: 'ansi', width: 80, height: 24, full: true, bytes: Buffer.from('\u001b[2Jhello').toString('base64') };
const socketEnv = { HERDR_SOCKET_PATH: '/controlled/unused.sock' };
const controlled = `const fs=require('node:fs');
fs.writeFileSync(process.env.LOG,JSON.stringify({pid:process.pid,args:process.argv.slice(2),cwd:process.cwd(),env:process.env}));
process.stdout.write(JSON.stringify(${JSON.stringify(frame)})+'\\n');
let pending=''; process.stdin.on('data',chunk=>{pending+=chunk; let i; while((i=pending.indexOf('\\n'))>=0){ const line=pending.slice(0,i);pending=pending.slice(i+1);fs.appendFileSync(process.env.LOG+'.input',line+'\\n');if(JSON.parse(line).type==='terminal.release')process.exit(0);}});
process.stdin.on('end',()=>process.exit(0));`;

test('terminal literal argv uses the registered native agent and isolates ambient credentials and socket overrides', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.HerdrTerminalRuntime, 'function');
  await fixture(controlled, async (binary, root) => {
    const log = join(root, 'started.json');
    process.env.ANYWHERE_TERMINAL_PRIVATE = 'must-not-inherit';
    const oldSocket = process.env.HERDR_SOCKET_PATH; process.env.HERDR_SOCKET_PATH = '/ambient/wrong.sock';
    try {
      const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent', cwd: root }], env: { LOG: log, HERDR_SOCKET_PATH: '/explicit/selected.sock' } });
      const session = await runtime.open(task);
      try {
        await session.ready;
        const metadata = JSON.parse(await readFile(log, 'utf8'));
        assert.deepEqual(metadata.args, ['terminal', 'session', 'control', 'native-agent', '--cols', '80', '--rows', '24']);
        assert.equal(metadata.cwd, root);
        assert.equal(metadata.env.ANYWHERE_TERMINAL_PRIVATE, undefined);
        assert.equal(metadata.env.HERDR_SOCKET_PATH, '/explicit/selected.sock');
        assert.equal(metadata.env.HOME, process.env.HOME);
        assert.equal(metadata.env.PATH, process.env.PATH);
        assert.equal(metadata.env.LANG, process.env.LANG);
        const { type: _type, ...expected } = { ...frame, seq: 1 };
        assert.deepEqual(session.takeFrames(), [expected]);
        await session.write({ seq: 1, type: 'input', text: 'literal $(touch forbidden);\n\u0003' });
        await session.write({ seq: 2, type: 'resize', cols: 100, rows: 30 });
      } finally { await session.stop(); }
      assert.deepEqual((await readFile(log + '.input', 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [
        { type: 'terminal.input', text: 'literal $(touch forbidden);\n\u0003' },
        { type: 'terminal.resize', cols: 100, rows: 30 },
        { type: 'terminal.release' },
      ]);
      const { pid } = JSON.parse(await readFile(log, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally { delete process.env.ANYWHERE_TERMINAL_PRIVATE; if (oldSocket === undefined) delete process.env.HERDR_SOCKET_PATH; else process.env.HERDR_SOCKET_PATH = oldSocket; }
  });
});

test('terminal observation receives full frames but never writes native input', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.HerdrTerminalRuntime, 'function');
  await fixture(controlled, async (binary, root) => {
    const log = join(root, 'started.json');
    const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], env: { ...socketEnv, LOG: log } });
    const session = await runtime.open({ ...task, session: { ...task.session, mode: 'observe' } });
    try {
      await session.ready;
      assert.equal(JSON.parse(await readFile(log, 'utf8')).args[2], 'observe');
      await assert.rejects(session.write({ seq: 1, type: 'input', text: 'forbidden' }), /observ|control/i);
    } finally { await session.stop(); }
  });
});

test('terminal maps any native first full sequence onto the broker cursor and validates native order separately', async () => {
  const path = './terminal.js'; const module = await import(path);
  const { type: _type, ...expected } = frame;
  const next = { ...frame, seq: 8, full: false };
  await fixture(`process.stdout.write(JSON.stringify(${JSON.stringify(frame)})+'\\n'+JSON.stringify(${JSON.stringify(next)})+'\\n'); process.stdin.resume();`, async binary => {
    const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], env: socketEnv });
    const session = await runtime.open({ ...task, after: 100 });
    try {
      await session.ready;
      const frames = session.takeFrames();
      for (let attempt = 0; frames.length < 2 && attempt < 100; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10)); frames.push(...session.takeFrames());
      }
      assert.deepEqual(frames, [{ ...expected, seq: 101 }, { ...expected, seq: 102, full: false }]);
    } finally { await session.stop(); }
  });
});

test('terminal accepts zero as the first native sequence without exposing it as a broker sequence', async () => {
  const path = './terminal.js'; const module = await import(path);
  await fixture(`console.log(JSON.stringify(${JSON.stringify({ ...frame, seq: 0 })})); process.stdin.resume();`, async binary => {
    const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], env: socketEnv });
    const session = await runtime.open(task);
    try {
      await session.ready;
      const { type: _type, ...expected } = { ...frame, seq: 1 };
      assert.deepEqual(session.takeFrames(), [expected]);
    } finally { await session.stop(); }
  });
});

test('terminal requires an explicit absolute socket and matching source before spawning', async () => {
  const path = './terminal.js'; const module = await import(path);
  for (const socket of [undefined, '', 'relative.sock']) {
    await assert.rejects(async () => {
      const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary: '/usr/bin/false', targets: [{ id: 'selected', agentId: 'native-agent' }], ...(socket === undefined ? {} : { env: { HERDR_SOCKET_PATH: socket } }) });
      const session = await runtime.open(task);
      await session.stop();
    }, /socket/i);
  }
  const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary: '/usr/bin/false', targets: [{ id: 'selected', agentId: 'native-agent' }], env: socketEnv });
  await assert.rejects(runtime.open({ ...task, session: { ...task.session, sourceId: 'foreign' } }), /source/i);
});

test('terminal accepts a frame at the canonical decoded byte limit', async () => {
  const path = './terminal.js'; const module = await import(path);
  const large = { ...frame, bytes: Buffer.alloc(TERMINAL_LIMITS.maxFrameBytes, 65).toString('base64') };
  await fixture(`console.log(JSON.stringify({...${JSON.stringify(frame)},bytes:Buffer.alloc(${TERMINAL_LIMITS.maxFrameBytes},65).toString('base64')})); process.stdin.resume();`, async binary => {
    const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], env: socketEnv });
    const session = await runtime.open(task);
    try {
      await session.ready;
      const { type: _type, ...expected } = { ...large, seq: 1 };
      assert.deepEqual(session.takeFrames(), [expected]);
    } finally { await session.stop(); }
  });
});

for (const [name, script] of [
  ['partial first frame', `console.log(JSON.stringify(${JSON.stringify({ ...frame, full: false })}));`],
  ['malformed JSON', `console.log('not-json');`],
  ['noncanonical base64', `console.log(JSON.stringify(${JSON.stringify({ ...frame, bytes: '!!!!' })}));`],
  ['unsafe sequence', `console.log(JSON.stringify(${JSON.stringify({ ...frame, seq: Number.MAX_SAFE_INTEGER + 1 })}));`],
  ['frame sequence gap', `console.log(JSON.stringify(${JSON.stringify(frame)})); console.log(JSON.stringify(${JSON.stringify({ ...frame, seq: 9, full: false })}));`],
  ['oversized line', `process.stdout.write('x'.repeat(400000));`],
] as const) {
  test(`terminal rejects ${name} and releases the wrapper`, async () => {
    const path = './terminal.js'; const module = await import(path).catch(() => undefined);
    assert.equal(typeof module?.HerdrTerminalRuntime, 'function');
    await fixture(script + '\nsetInterval(()=>{},1000);', async (binary) => {
      const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], timeoutMs: 1000, env: socketEnv });
      const session = await runtime.open(task);
      try { await session.ready.catch(() => undefined); await session.finished; assert.match(session.error ?? '', /frame|sequence|JSON|base64|bound|unknown/i); }
      finally { await session.stop(); }
    });
  });
}

test('terminal rejects replayed command sequences and abort reaps a blocked native stream', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.HerdrTerminalRuntime, 'function');
  await fixture(controlled, async (binary, root) => {
    const log = join(root, 'started.json'); const controller = new AbortController();
    const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], env: { ...socketEnv, LOG: log } });
    const session = await runtime.open(task, controller.signal);
    try {
      await session.ready;
      await assert.rejects(session.write({ seq: 2, type: 'input', text: 'gap' }), /sequence|gap/i);
      await session.write({ seq: 1, type: 'input', text: 'once' });
      await assert.rejects(session.write({ seq: 1, type: 'input', text: 'once' }), /sequence|replay/i);
      controller.abort(); await session.finished;
      assert.equal(session.closed, true);
    } finally { await session.stop(); }
  });
});

test('terminal runtime rejects unregistered local targets before spawning', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.HerdrTerminalRuntime, 'function', 'native terminal runtime exists');
  const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary: '/usr/bin/false', targets: [{ id: 'selected', agentId: 'native-agent' }], env: socketEnv });
  await assert.rejects(runtime.open({ ...task, nativeTargetId: 'other' }), /registered|selected/i);
});

test('terminal readiness timeout stops only the wrapper and preserves the native process', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.HerdrTerminalRuntime, 'function', 'native terminal runtime exists');
  await fixture(`const fs=require('node:fs'); fs.writeFileSync(process.env.LOG,JSON.stringify({pid:process.pid})); setInterval(()=>{},1000);\n`, async (binary, root) => {
    const log = join(root, 'started.json');
    const native = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    try {
      await once(native, 'spawn');
      const runtime = new module.HerdrTerminalRuntime({ sourceId: 'source', binary, targets: [{ id: 'selected', agentId: 'native-agent' }], timeoutMs: 1000, env: { ...socketEnv, LOG: log } });
      const session = await runtime.open(task);
      await assert.rejects(session.ready, /timeout|frame|unknown/i);
      await session.stop();
      const { pid } = JSON.parse(await readFile(log, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'wrapper has been reaped');
      assert.equal(process.kill(native.pid!, 0), true, 'independent native process survives wrapper shutdown');
    } finally { const exited = once(native, 'close'); native.kill('SIGKILL'); await exited; }
  });
});
