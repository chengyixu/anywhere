import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const stamp = '2026-10-14T00:00:00.000Z';
const resource = { id: 'source', ownerId: 'owner', kind: 'source', name: 'Mac', enabled: true, config: {}, capabilities: [], revision: 1, createdAt: stamp, updatedAt: stamp };
const binding = { id: 'binding', ownerId: 'owner', sourceId: 'source', projectId: 'project', threadId: 'thread', agent: 'pi', nativeSessionId: 'native', gatewaySessionId: 'gateway', createdAt: stamp };
const run = { id: 'run', ownerId: 'owner', projectId: 'project', threadId: 'thread', requestId: 'request', input: 'hello', output: '', mode: 'discuss', state: 'queued', createdAt: stamp, updatedAt: stamp };
const health = { status: 'ok', version: '0.1.0', database: 'ready', agent: 'unconfigured', archive: 'unconfigured', embeddings: 'unconfigured' };
async function serverTest(action: (baseUrl: string, requests: Array<{ method: string; path: string; body: unknown }>) => Promise<void>) {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    assert.equal(req.headers.authorization, 'Bearer cli-private-token');
    requests.push({ method: req.method!, path: req.url!, body });
    const path = req.url!.split('?')[0];
    const value = path === '/api/health' ? health : path === '/api/me' ? { ownerId: 'owner', subjectId: 'source', admin: true, projectIds: ['project'] }
      : path === '/api/resources' && req.method === 'GET' ? [resource]
      : req.method === 'DELETE' ? { ok: true }
      : path?.startsWith('/api/resources') || path === '/api/socials/bindings' ? resource
      : path === '/api/bindings' ? req.method === 'GET' ? [binding] : binding
      : path === '/api/context/search' ? { hits: [], semantic: 'unavailable', notice: 'not configured' }
      : path === '/api/context/catchup' ? { items: [], cursor: 0, hasMore: false }
      : path === '/api/context/ack' ? { cursor: body.through }
      : path?.startsWith('/api/context/') ? []
      : path === '/api/runs' && req.method === 'GET' ? [run]
      : path?.startsWith('/api/runs') ? run
      : path === '/api/archive/sync' ? { imported: 2, bindings: 1, errors: [] }
      : path === '/api/tokens' ? { id: 'token-id', token: 'new-issued-token-01234567890123456789' } : {};
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try { await action(`http://127.0.0.1:${address.port}`, requests); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test('CLI dispatches resource CRUD, native enrollment/binding, context, runs, archive, tokens and socials', async () => {
  const modulePath = './main.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.runCli, 'function', 'real command dispatcher exists');
  await serverTest(async (baseUrl, requests) => {
    const outputs: unknown[] = []; const errors: unknown[] = [];
    const env = { ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'cli-private-token' };
    const invoke = async (args: string[]) => {
      const code = await module.runCli([...args, '--json'], { env, stdout: (text: string) => outputs.push(JSON.parse(text)), stderr: (text: string) => errors.push(JSON.parse(text)) });
      assert.equal(code, 0, JSON.stringify(errors)); return outputs.at(-1);
    };
    await invoke(['resources', 'list', '--kind', 'source']);
    await invoke(['resources', 'get', 'source']);
    await invoke(['resources', 'create', '--data', '{"kind":"project","name":"Project"}']);
    await invoke(['resources', 'update', 'source', '--revision', '1', '--data', '{"name":"Renamed"}']);
    await invoke(['resources', 'delete', 'source']);
    await invoke(['enroll', '--name', 'Mac', '--parent', 'device', '--data', '{"config":{"runtime":"herdr","targets":[{"id":"work","nativeTargetId":"native"}]}}']);
    await invoke(['bind', '--source', 'source', '--project', 'project', '--thread', 'thread', '--agent', 'pi', '--native-session', 'native']);
    await invoke(['bindings', 'list']);
    const found = await invoke(['context', 'search', 'hello world', '--project', 'project']);
    assert.deepEqual(found, { hits: [], semantic: 'unavailable', notice: 'not configured' });
    await invoke(['context', 'fetch', 'id/space', '--neighbors', '0']);
    await invoke(['context', 'catchup', '--project', 'project', '--consumer', 'native']);
    await invoke(['context', 'ack', '--project', 'project', '--consumer', 'native', '--through', '0']);
    const status = await invoke(['context', 'status', '--project', 'project', '--consumer', 'native']);
    assert.deepEqual(status, { projectId: 'project', consumer: 'native', cursor: 0, hasMore: false, pending: false });
    await invoke(['runs', 'submit', '--project', 'project', '--thread', 'thread', '--input', 'hello', '--request-id', 'request']);
    await invoke(['runs', 'get', 'run']); await invoke(['runs', 'list', '--thread', 'thread']); await invoke(['runs', 'cancel', 'run']);
    await invoke(['archive', 'sync']);
    await invoke(['token', 'create', '--subject', 'source', '--project', 'project', '--label', 'Native source']);
    await invoke(['token', 'revoke', 'token-id']);
    await invoke(['socials', 'bind', '--connection', 'telegram', '--sender', 'user', '--chat', 'chat', '--project', 'project', '--thread', 'thread']);
    await invoke(['status']);
    assert.deepEqual(requests.map(r => [r.method, r.path]), [
      ['GET', '/api/resources?kind=source'], ['GET', '/api/resources'], ['POST', '/api/resources'], ['PATCH', '/api/resources/source'], ['DELETE', '/api/resources/source'],
      ['POST', '/api/resources'], ['POST', '/api/bindings'], ['GET', '/api/bindings'], ['POST', '/api/context/search'], ['GET', '/api/context/id%2Fspace?neighbors=0'],
      ['GET', '/api/context/catchup?projectId=project&consumer=native&limit=30'], ['POST', '/api/context/ack'], ['GET', '/api/context/catchup?projectId=project&consumer=native&limit=1'],
      ['POST', '/api/runs'], ['GET', '/api/runs/run'], ['GET', '/api/runs?threadId=thread'], ['POST', '/api/runs/run/cancel'], ['POST', '/api/archive/sync'],
      ['POST', '/api/tokens'], ['DELETE', '/api/tokens/token-id'], ['POST', '/api/socials/bindings'], ['GET', '/api/health'], ['GET', '/api/me'],
    ]);
    assert.deepEqual(requests[3]?.body, { patch: { name: 'Renamed' }, revision: 1 });
    assert.deepEqual(requests[5]?.body, { kind: 'source', name: 'Mac', parentId: 'device', config: { runtime: 'herdr', targets: [{ id: 'work', nativeTargetId: 'native' }] }, enabled: true, capabilities: [] });
    assert.deepEqual(requests[18]?.body, { subjectId: 'source', projectIds: ['project'], label: 'Native source' });
    assert.equal(errors.length, 0);
  });
});

test('CLI social binding supports remote Pi Work and optional native selection', async () => {
  const { runCli } = await import('./main.js');
  await serverTest(async (baseUrl, requests) => {
    const options = { env: { ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'cli-private-token' }, stdout: (_text:string) => {}, stderr: (_text:string) => {} };
    const base = ['socials','bind','--connection','wechat','--sender','sender','--chat','chat','--project','project','--thread','thread'];
    assert.equal(await runCli([...base,'--mode','work'], options), 0);
    assert.deepEqual((requests[0]?.body as {execution:unknown}).execution, {mode:'work'});
    assert.equal(await runCli([...base,'--mode','work','--target','native'], options), 0);
    assert.deepEqual((requests[1]?.body as {execution:unknown}).execution, {mode:'work',targetId:'native'});
  });
});

test('CLI rejects invalid inputs before network and prints safe JSON errors', async () => {
  const modulePath = './main.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.runCli, 'function');
  await serverTest(async (baseUrl, requests) => {
    const stdout: string[] = []; const stderr: string[] = [];
    const options = { env: { ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'cli-private-token' }, stdout: (text: string) => stdout.push(text), stderr: (text: string) => stderr.push(text) };
    for (const args of [ ['resources', 'create', '--data', 'private-secret malformed'], ['resources', 'update', 'source', '--revision', '0', '--data', '{}'], ['context', 'ack', '--project', 'project', '--consumer', 'native', '--through', '-1'], ['runs', 'submit', '--project', 'project', '--thread', 'thread', '--input', 'hello', '--mode', 'attach'], ['token', 'create', '--subject', 'source', '--project', 'project', '--label', 'Native', '--unknown', 'private-secret'] ]) {
      assert.equal(await module.runCli(args, options), 1);
    }
    assert.equal(requests.length, 0); assert.equal(stdout.length, 0);
    for (const text of stderr) { const value = JSON.parse(text); assert(value.error.code); assert(!text.includes('private-secret')); assert(!text.includes('cli-private-token')); }
  });
});

test('CLI preserves unknown mutation outcomes and redacts server credentials without retrying', async () => {
  const { runCli } = await import('./main.js'); let requests = 0;
  const server = createServer((_req, res) => {
    requests++; res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'unavailable', message: 'cli-private-token unknown outcome' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    let stderr = ''; let stdout = '';
    const code = await runCli(['resources', 'create', '--data', '{"kind":"device","name":"Mac"}'], {
      env: { ANYWHERE_URL: `http://127.0.0.1:${address.port}`, ANYWHERE_TOKEN: 'cli-private-token' }, stdout: text => stdout += text, stderr: text => stderr += text,
    });
    assert.equal(code, 1); assert.equal(requests, 1); assert.equal(stdout, '');
    assert.deepEqual(JSON.parse(stderr), { error: { code: 'unavailable', message: '[redacted] unknown outcome', status: 503 } });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('actual CLI executable returns JSON help without credentials', async () => {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', '--help'], { cwd, env: { PATH: process.env.PATH } });
  let stdout = ''; let stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  assert.equal(code, 0, stderr); assert.equal(stderr, ''); assert(JSON.parse(stdout).commands.includes('mcp'));
});
