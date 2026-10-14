import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AgentTools, Store } from '../../domain/ports.js';
import type { Run, SessionBinding } from '../../contracts/index.js';

const run: Run = { id: 'r', ownerId: 'owner', projectId: 'project', threadId: 'thread', requestId: 'req', input: 'Look up evidence.', output: '', mode: 'discuss', state: 'running', createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z' };
const tools: AgentTools = { search: async () => [], fetch: async () => [] };

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Operation did not settle within ${milliseconds}ms`)), milliseconds); })]);
  } finally { clearTimeout(timer!); }
}

function reply(res: import('node:http').ServerResponse, delta: object, finishReason = 'stop') {
  res.setHeader('Content-Type', 'text/event-stream');
  for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: finishReason }]) {
    res.write(`data: ${JSON.stringify({ id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'controlled-model', choices: [choice] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

async function savedSessions(root: string): Promise<string[]> {
  const content: string[] = [];
  for (const dir of await readdir(root)) {
    for (const file of await readdir(join(root, dir))) content.push(await readFile(join(root, dir, file), 'utf8'));
  }
  return content;
}

// Removing redirect rejection would send the retained conversation and gateway session to this other origin.
test('Pi rejects HTTP redirects before sending conversation or session data to another origin', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const received: Array<{ body: string; session: string | undefined }> = [];
  const target = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    received.push({ body, session: req.headers['x-magpie-session'] as string | undefined });
    reply(res, { content: 'Redirected reply' });
  });
  await new Promise<void>(r => target.listen(0, '127.0.0.1', r));
  const targetAddress = target.address(); assert.ok(targetAddress && typeof targetAddress !== 'string');
  let requests = 0, redirectStatus = 307;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the original request */ }
    requests++;
    res.writeHead(redirectStatus, { location: `http://127.0.0.1:${targetAddress.port}/v1/chat/completions` });
    res.end('controlled-key');
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  try {
    const a = upstream.address(); assert.ok(a && typeof a !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, sourceId: 's' });
    for (const status of [307, 308, 301, 302, 303]) {
      redirectStatus = status;
      const outcome = await runner.run({ ...run, id: `redirect-${status}`, input: 'Private retained evidence' }, { ...tools, gatewaySessionId: 'private-gateway' }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
      assert.deepEqual(received, [], `HTTP ${status} must not reach the redirect origin`);
      assert.equal(outcome.error?.code, 'agent_unavailable');
      assert.equal(outcome.error?.message.includes('controlled-key'), false);
    }
    assert.equal(requests, 5, 'redirect errors must not be retried');
    for (const content of await savedSessions(root)) assert.equal(content.includes('controlled-key'), false);
  } finally {
    await new Promise<void>((r, j) => upstream.close(e => e ? j(e) : r()));
    await new Promise<void>((r, j) => target.close(e => e ? j(e) : r()));
    await rm(root, { recursive: true, force: true });
  }
});

// Ignoring tool cancellation would keep the run and its thread busy until storage finally settles.
for (const contextTool of ['context_search', 'context_read'] as const) {
  for (const cancellation of ['deadline', 'explicit'] as const) {
    test(`Pi ${cancellation} cancellation releases a held ${contextTool} and its thread`, async () => {
      const { PiAgentRunner } = await import('./runner.js');
      const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
      const started = deferred(), held = deferred();
      let requests = 0;
      const upstream = createServer(async (req, res) => {
        for await (const _chunk of req) { /* consume the original request */ }
        requests++;
        if (requests === 1) reply(res, { tool_calls: [{ index: 0, id: 'held-call', type: 'function', function: { name: contextTool, arguments: contextTool === 'context_search' ? '{"query":"evidence"}' : '{"id":"evidence-id"}' } }] }, 'tool_calls');
        else reply(res, { content: 'Thread available' });
      });
      await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
      const a = upstream.address(); assert.ok(a && typeof a !== 'string');
      const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, sourceId: 's', timeoutMs: cancellation === 'deadline' ? 100 : 5000 });
      const hold = async () => { started.resolve(); await held.promise; return []; };
      const boundTools: AgentTools = { gatewaySessionId: 'g', search: hold, fetch: hold };
      const pending = runner.run(run, boundTools).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
      try {
        await within(started.promise, 2000);
        if (cancellation === 'explicit') await within(runner.cancel(run.id), 500);
        const outcome = await within(pending, 500);
        assert.equal(outcome.error?.code, 'run_cancelled');
        assert.equal(requests, 1, 'a cancelled tool must not cause a follow-up or retry');
        assert.equal(await runner.run({ ...run, id: 'next-run', requestId: 'next-request' }, boundTools), 'Thread available');
        assert.equal(requests, 2);
        held.reject(new Error('late-storage-controlled-key'));
        await new Promise<void>(r => setImmediate(r));
        for (const content of await savedSessions(root)) {
          assert.equal(content.includes('controlled-key'), false, 'late storage failures must not be persisted');
          assert.equal(content.includes('Thread available'), true);
        }
      } finally {
        held.resolve();
        await pending;
        await new Promise<void>((r, j) => upstream.close(e => e ? j(e) : r()));
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test('real Pi SDK sends Magpie auth/session header, only explicit context tools, and persists/resumes its thread', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const requests: Array<{ body: any; session: string | undefined }> = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer controlled-key');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); requests.push({ body, session: req.headers['x-magpie-session'] as string | undefined });
    res.setHeader('Content-Type', 'text/event-stream');
    const delta = requests.length === 1 ? { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'context_search', arguments: '{"query":"evidence"}' } }] } : { content: 'Verified reply' };
    res.write(`data: ${JSON.stringify({ id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'controlled-model', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'controlled-model', choices: [{ index: 0, delta: {}, finish_reason: requests.length === 1 ? 'tool_calls' : 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const bindings: SessionBinding[] = [];
  const store = { createBinding: async (principal, input) => {
    assert.equal(principal.ownerId, 'owner'); assert.deepEqual(principal.projectIds, ['project']);
    const binding = { ...input, id: 'binding', ownerId: principal.ownerId, gatewaySessionId: 'opaque-gateway', createdAt: run.createdAt };
    bindings.push(binding); return binding;
  } } satisfies Pick<Store, 'createBinding'>;
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const config = { apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, sourceId: 'pi-source', store };
    const runner = new PiAgentRunner(config);
    let searchProject = '', streamed = '';
    assert.equal(await runner.run(run, { ...tools, search: async (_q, p) => { searchProject = p; return []; } }, text => { streamed += text; }), 'Verified reply');
    assert.equal(searchProject, 'project'); assert.equal(streamed, 'Verified reply');
    assert.equal(requests[0]?.session, 'opaque-gateway');
    assert.equal(requests[0]?.body.model, 'controlled-model');
    assert.deepEqual(requests[0]?.body.tools.map((t: any) => t.function.name).sort(), ['context_read', 'context_search']);
    assert.equal(requests[1]?.body.messages.some((m: any) => m.role === 'tool' && m.content.includes('[]')), true);
    const next = new PiAgentRunner(config);
    assert.equal(await next.run({ ...run, id: 'r2', requestId: 'req2', input: 'Continue.' }, tools), 'Verified reply');
    assert.equal(bindings[0]?.nativeSessionId, bindings[1]?.nativeSessionId);
    const provided = new PiAgentRunner({ ...config, store: undefined });
    assert.equal(await provided.run({ ...run, id: 'r3', requestId: 'req3', input: 'Bound by application.' }, { ...tools, gatewaySessionId: 'application-gateway' }), 'Verified reply');
    assert.equal(requests[3]?.session, 'application-gateway');
    assert.equal(bindings.length, 2);
    assert.equal(requests[2]?.body.messages.some((m: any) => m.role === 'assistant' && m.content === 'Verified reply'), true);
    const directories = await readdir(root); const files = await readdir(join(root, directories[0]!));
    assert.ok(files.some(f => f.endsWith('.jsonl')));
    const saved = await readFile(join(root, directories[0]!, files.find(f => f.endsWith('.jsonl'))!), 'utf8');
    assert.ok(saved.includes('Verified reply')); assert.ok(!saved.includes('controlled-key'));
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi configuration is explicit and upstream failure is not retried or treated as success', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  assert.throws(() => new PiAgentRunner({ apiUrl: '', apiKey: '', model: '', sessionDir: '', sourceId: '', store: {} as Pick<Store, 'createBinding'> }), { code: 'agent_unconfigured' });
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-')); let requests = 0;
  const server = createServer((_req, res) => { requests++; res.writeHead(500); res.end('controlled-key'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const a = server.address(); assert.ok(a && typeof a !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, sourceId: 's', store: { createBinding: async (p, input) => ({ ...input, id: 'b', ownerId: p.ownerId, gatewaySessionId: 'g', createdAt: run.createdAt }) } });
    await assert.rejects(runner.run(run, tools), (e: any) => e.code === 'agent_unavailable' && !e.message.includes('controlled-key'));
    assert.equal(requests, 1);
    const directories = await readdir(root); const files = await readdir(join(root, directories[0]!));
    for (const file of files) assert.equal((await readFile(join(root, directories[0]!, file), 'utf8')).includes('controlled-key'), false, 'provider credentials must not survive in persisted error messages');
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});
