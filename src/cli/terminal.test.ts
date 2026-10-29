import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { AnywhereClient } from '../client/index.js';
import { TerminalExchangeSchema } from '../contracts/terminal.js';
const session = { id: 'terminal', sourceId: 'source', projectId: 'project', threadId: 'thread', targetId: 'work', mode: 'control', cols: 80, rows: 24, state: 'opening', cursor: 0 };
const task = { session, lease: 'lease', nativeTargetId: 'selected', after: 0 };
const principal = { subjectId: 'source', ownerId: 'owner', admin: false, projectIds: ['project'] };
const config = { sourceId: 'source', binary: '/usr/bin/false', targets: [{ id: 'selected', agentId: 'native-agent' }], env: { HERDR_SOCKET_PATH: '/controlled/unused.sock' } };
const frame = { type: 'terminal.frame', seq: 7, encoding: 'ansi', width: 80, height: 24, full: true, bytes: Buffer.from('\u001b[2Jhello').toString('base64') };
const { type: _type, ...canonicalFrame } = { ...frame, seq: 1 };

async function fixture(action: (binary: string, root: string) => Promise<void>) {
  const root = await mkdtemp(fileURLToPath(new URL('.test-terminal-', import.meta.url)));
  const binary = join(root, 'controlled.cjs');
  await writeFile(binary, `#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(process.env.LOG,JSON.stringify({pid:process.pid,args:process.argv.slice(2)}));console.log(JSON.stringify(${JSON.stringify(frame)}));let p='';process.stdin.on('data',c=>{p+=c;let i;while((i=p.indexOf('\\n'))>=0){let line=p.slice(0,i);p=p.slice(i+1);fs.appendFileSync(process.env.LOG+'.input',line+'\\n');if(JSON.parse(line).type==='terminal.release')process.exit(0);}});process.stdin.on('end',()=>process.exit(0));`, { mode: 0o700 });
  try { await action(binary, root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('terminal connector verifies source identity before claiming or opening', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.runTerminalConnector, 'function', 'terminal connector exists');
  let claimed = false;
  await assert.rejects(module.runTerminalConnector({ me: async () => ({ ...principal, subjectId: 'foreign' }), claimTerminal: async () => { claimed = true; return null; } }, config, { once: true }), /source identity/i);
  assert.equal(claimed, false);
});

test('terminal connector uploads native frames and only reports commands after successful wrapper writes', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.runTerminalConnector, 'function');
  await fixture(async (binary, root) => {
    const log = join(root, 'started.json'); const exchanges: any[] = [];
    const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async (_source: string, _id: string, input: any) => {
      exchanges.push(input);
      if (exchanges.length === 1) return { commands: [{ seq: 1, type: 'input', text: 'echo literal $(no-shell)\n' }, { seq: 2, type: 'resize', cols: 100, rows: 30 }], closed: false };
      return { commands: [], closed: true };
    } };
    assert.deepEqual(await module.runTerminalConnector(client, { ...config, binary, env: { ...config.env, LOG: log } }, { once: true }), { claimed: 1, closed: 1 });
    assert.deepEqual(exchanges[0], { lease: 'lease', frames: [canonicalFrame], afterCommand: 0 });
    assert.equal(exchanges[1].afterCommand, 2);
    const inputs = (await readFile(log + '.input', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(inputs, [{ type: 'terminal.input', text: 'echo literal $(no-shell)\n' }, { type: 'terminal.resize', cols: 100, rows: 30 }, { type: 'terminal.release' }]);
    const { pid } = JSON.parse(await readFile(log, 'utf8')); assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
});

test('terminal connector stops and reports unknown once after uncertain exchange without replaying input', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.runTerminalConnector, 'function');
  await fixture(async (binary, root) => {
    const log = join(root, 'started.json'); const exchanges: any[] = []; let claims = 0;
    const client = { me: async () => principal, claimTerminal: async () => { claims++; return task; }, exchangeTerminal: async (_source: string, _id: string, input: any) => {
      exchanges.push(input);
      if (exchanges.length === 1) return { commands: [{ seq: 1, type: 'input', text: 'once' }], closed: false };
      throw new Error('response lost');
    } };
    await assert.rejects(module.runTerminalConnector(client, { ...config, binary, env: { ...config.env, LOG: log } }, { once: true }), /unknown|exchange/i);
    assert.equal(claims, 1); assert.equal(exchanges.length, 3, 'one failed exchange followed by one non-retried closure report');
    assert.equal(exchanges[2].closed, true); assert.match(exchanges[2].error, /unknown/i); assert.equal(exchanges[2].afterCommand, 1); assert.deepEqual(exchanges[2].frames, []);
    const inputs = (await readFile(log + '.input', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(inputs, [{ type: 'terminal.input', text: 'once' }, { type: 'terminal.release' }]);
  });
});

test('terminal connector refuses command gaps and repeated leases without native reexecution', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.runTerminalConnector, 'function');
  await fixture(async (binary, root) => {
    const log = join(root, 'started.json'); const exchanges: any[] = [];
    const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async (_source: string, _id: string, input: any) => { exchanges.push(input); return { commands: [{ seq: 2, type: 'input', text: 'gap' }], closed: false }; } };
    await assert.rejects(module.runTerminalConnector(client, { ...config, binary, env: { ...config.env, LOG: log } }, { once: true }), /sequence|gap/i);
    assert.equal(exchanges.length, 2); assert.equal(exchanges[1].afterCommand, 0); assert.equal(exchanges[1].closed, true);
    assert.deepEqual((await readFile(log + '.input', 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ type: 'terminal.release' }]);
  });
});

test('terminal connector validates the entire command batch before writing any input', async () => {
  const path = './terminal.js'; const module = await import(path);
  await fixture(async (binary, root) => {
    const log = join(root, 'started.json'); const exchanges: any[] = [];
    const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async (_source: string, _id: string, input: any) => {
      exchanges.push(input); return { commands: [{ seq: 1, type: 'input', text: 'must not write' }, { seq: 3, type: 'input', text: 'gap' }], closed: false };
    } };
    await assert.rejects(module.runTerminalConnector(client, { ...config, binary, env: { ...config.env, LOG: log } }, { once: true }), /sequence|gap/i);
    assert.deepEqual((await readFile(log + '.input', 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ type: 'terminal.release' }]);
    assert.equal(exchanges[1].afterCommand, 0);
  });
});

test('terminal connector rejects a repeated session or lease without reopening its native target', async () => {
  const path = './terminal.js'; const module = await import(path);
  let opens = 0; let stops = 0;
  const runtime = { open: async () => { opens++; return { ready: Promise.resolve(), finished: new Promise<void>(() => {}), closed: false, error: undefined, takeFrames: () => [canonicalFrame], write: async () => {}, stop: async () => { stops++; } }; } };
  const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async () => ({ commands: [], closed: true }) };
  await assert.rejects(module.runTerminalConnector(client, config, { runtime, pollMs: 100 }), /repeat|previous|lease/i);
  assert.equal(opens, 1); assert.equal(stops, 1);
});

test('terminal connector refuses task source and project mismatches without opening a native target', async () => {
  const path = './terminal.js'; const module = await import(path);
  for (const session of [{ ...task.session, sourceId: 'foreign' }, { ...task.session, projectId: 'foreign' }]) {
    let opens = 0;
    const client = { me: async () => principal, claimTerminal: async () => ({ ...task, session }), exchangeTerminal: async () => ({ commands: [], closed: true }) };
    await assert.rejects(module.runTerminalConnector(client, config, { once: true, runtime: { open: async () => { opens++; throw new Error('unexpected launch'); } } }), /source|project|grant/i);
    assert.equal(opens, 0);
  }
});

test('terminal connector uses the shared HTTP client and never retries a dropped exchange response', async () => {
  const path = './terminal.js'; const module = await import(path);
  await fixture(async (binary, root) => {
    const log = join(root, 'started.json'); const requests: any[] = []; const exchanges: any[] = [];
    const server = createServer(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/me') { res.end(JSON.stringify(principal)); return; }
      if (req.url === '/api/runtime/source/terminals/claim') { res.end(JSON.stringify(task)); return; }
      const input = JSON.parse(body); exchanges.push(input);
      if (!TerminalExchangeSchema.safeParse(input).success) { res.writeHead(400); res.end('{}'); return; }
      if (exchanges.length === 1) { res.end(JSON.stringify({ commands: [{ seq: 1, type: 'input', text: 'once over HTTP' }], closed: false })); return; }
      if (exchanges.length === 2) { req.socket.destroy(); return; }
      res.end(JSON.stringify({ commands: [], closed: true }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    try {
      const client = new AnywhereClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'controlled-token', timeoutMs: 2000 });
      await assert.rejects(module.runTerminalConnector(client, { ...config, binary, env: { ...config.env, LOG: log } }, { once: true }), /unknown|exchange/i);
      assert.deepEqual(requests.map(r => [r.method, r.path]), [['GET', '/api/me'], ['POST', '/api/runtime/source/terminals/claim'], ...Array.from({ length: 3 }, () => ['POST', '/api/runtime/source/terminals/terminal/exchange'])]);
      assert.ok(requests.every(r => r.authorization === 'Bearer controlled-token'));
      assert.deepEqual(exchanges[0].frames, [canonicalFrame]);
      assert.deepEqual(exchanges[2].frames, []); assert.equal(exchanges[2].closed, true); assert.equal(exchanges[2].afterCommand, 1); assert.match(exchanges[2].error, /unknown/i);
      assert.deepEqual((await readFile(log + '.input', 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ type: 'terminal.input', text: 'once over HTTP' }, { type: 'terminal.release' }]);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });
});

test('terminal connector stops an outstanding exchange when its native wrapper disconnects', async () => {
  const path = './terminal.js'; const module = await import(path);
  let finish!: () => void; let stops = 0; const exchanges: any[] = [];
  const native = { ready: Promise.resolve(), finished: new Promise<void>(resolve => { finish = resolve; }), closed: false, error: undefined as string | undefined, takeFrames: () => [canonicalFrame], write: async () => {}, stop: async () => { stops++; } };
  const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async (_source: string, _id: string, input: any, signal?: AbortSignal) => {
    exchanges.push(input);
    if (input.closed) return { commands: [], closed: true };
    native.closed = true; native.error = 'native disconnected'; finish();
    return new Promise<never>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(new Error('disconnected')), { once: true }); });
  } };
  await assert.rejects(module.runTerminalConnector(client, config, { once: true, runtime: { open: async () => native } }), /unknown/i);
  assert.equal(stops, 1); assert.equal(exchanges.length, 2); assert.equal(exchanges[1].closed, true); assert.deepEqual(exchanges[1].frames, []);
});

test('terminal connector never acknowledges a native write that fails', async () => {
  const path = './terminal.js'; const module = await import(path);
  let writes = 0; let stops = 0; const exchanges: any[] = [];
  const native = { ready: Promise.resolve(), finished: new Promise<void>(() => {}), closed: false, error: undefined, takeFrames: () => [canonicalFrame], write: async () => { writes++; throw new Error('write uncertain'); }, stop: async () => { stops++; } };
  const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async (_source: string, _id: string, input: any) => {
    exchanges.push(input); return { commands: [{ seq: 1, type: 'input', text: 'uncertain' }], closed: false };
  } };
  await assert.rejects(module.runTerminalConnector(client, config, { once: true, runtime: { open: async () => native } }), /unknown/i);
  assert.equal(writes, 1); assert.equal(stops, 1); assert.equal(exchanges.length, 2); assert.equal(exchanges[1].afterCommand, 0);
});

test('terminal connector abort releases the wrapper and aborts an outstanding exchange', async () => {
  const path = './terminal.js'; const module = await import(path).catch(() => undefined);
  assert.equal(typeof module?.runTerminalConnector, 'function');
  await fixture(async (binary, root) => {
    const log = join(root, 'started.json'); const controller = new AbortController(); let exchanges = 0;
    const client = { me: async () => principal, claimTerminal: async () => task, exchangeTerminal: async (_source: string, _id: string, input: any, signal?: AbortSignal) => {
      exchanges++;
      if (input.closed) return { commands: [], closed: true };
      controller.abort(); assert.equal(signal?.aborted, true); throw new Error('aborted');
    } };
    const result = await module.runTerminalConnector(client, { ...config, binary, env: { ...config.env, LOG: log } }, { signal: controller.signal });
    assert.deepEqual(result, { claimed: 1, closed: 1 }); assert.equal(exchanges, 2);
    const { pid } = JSON.parse(await readFile(log, 'utf8')); assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
});
