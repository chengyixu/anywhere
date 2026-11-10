import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AgentTools } from '../../domain/ports.js';
import type { ContextItem, Run, SearchResult } from '../../contracts/index.js';

const run: Run = { id: 'r', ownerId: 'owner', threadId: 'thread', requestId: 'req', input: 'Look up evidence.', output: '', mode: 'discuss', state: 'running', createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z' };
const emptySearch: SearchResult = { hits: [], semantic: 'not_requested' };
const nativeSearch = { hits: [{ agent: 'codex', sessionId: 'codex-session', source:'gateway' as const, role: 'user' as const, kind: 'text', excerpt: 'native owner context evidence' }], searched: 3, total: 3, cut: false, unread: false, notice: 'Magpie session search is lexical and only finds retained transcript text.' };
const tools: AgentTools = { search: async () => emptySearch, fetch: async () => [] };
const evidence: ContextItem = { id: 'evidence-id', ownerId: 'owner', threadId: 'thread', sourceId: 'source', nativeSessionId: 'native-session', archiveId: 'archive', role: 'assistant', text: '', occurredAt: run.createdAt, sequence: 1, cut: false, metadata: {} };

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

function wireText(message: any): string {
  return typeof message.content === 'string' ? message.content : (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');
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
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    for (const status of [307, 308, 301, 302, 303]) {
      redirectStatus = status;
      const outcome = await runner.run({ ...run, id: `redirect-${status}`, input: 'Private retained evidence' }, tools).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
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
for (const contextTool of ['context_search', 'context_read', 'context_recent'] as const) {
  for (const cancellation of ['deadline', 'explicit'] as const) {
    test(`Pi ${cancellation} cancellation releases a held ${contextTool} and its thread`, async () => {
      const { PiAgentRunner } = await import('./runner.js');
      const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
      const started = deferred(), held = deferred();
      let requests = 0;
      const upstream = createServer(async (req, res) => {
        for await (const _chunk of req) { /* consume the original request */ }
        requests++;
        if (requests === 1) reply(res, { tool_calls: [{ index: 0, id: 'held-call', type: 'function', function: { name: contextTool, arguments: contextTool === 'context_search' ? '{"query":"evidence"}' : contextTool === 'context_read' ? '{"id":"evidence-id"}' : '{}' } }] }, 'tool_calls');
        else reply(res, { content: 'Thread available' });
      });
      await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
      const a = upstream.address(); assert.ok(a && typeof a !== 'string');
      const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, timeoutMs: cancellation === 'deadline' ? 100 : 5000 });
      const hold = async () => { started.resolve(); await held.promise; return []; };
      const boundTools: AgentTools = { search: async () => { await hold(); return emptySearch; }, fetch: hold, recent: hold, authorize:async()=>{} };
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

test('Pi Stop during provider authorization sends no HTTP and releases the thread', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const started = deferred(), held = deferred(); let requests = 0, authorized = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    requests++; reply(res, { content: 'Thread available' });
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  const address = upstream.address(); assert.ok(address && typeof address !== 'string');
  const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
  const pending = runner.run(run, { ...tools, authorize: async () => { if (++authorized === 2) { started.resolve(); await held.promise; } } }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
  try {
    await within(started.promise, 2000); await within(runner.cancel(run.id), 500);
    assert.equal((await within(pending, 500)).error?.code, 'run_cancelled');
    assert.equal(requests, 0); held.reject(new Error('late-authorize-controlled-key'));
    assert.equal(await runner.run({ ...run, id: 'after-authorize-stop' }, tools), 'Thread available');
    for (const content of await savedSessions(root)) assert.equal(content.includes('controlled-key'), false);
  } finally { held.resolve(); await pending; await new Promise<void>((r, j) => upstream.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi Stop while authorizing a tool batch blocks storage and Work mutations', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const started = deferred(), held = deferred(); let requests = 0, searched = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    requests++;
    if (requests === 1) reply(res, { tool_calls: [
      { index: 0, id: 'held-search', type: 'function', function: { name: 'context_search', arguments: '{"query":"evidence"}' } },
      { index: 1, id: 'held-write', type: 'function', function: { name: 'write', arguments: '{"path":"cancelled.txt","content":"Must not execute"}' } },
    ] }, 'tool_calls');
    else reply(res, { content: 'Thread available' });
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  const address = upstream.address(); assert.ok(address && typeof address !== 'string');
  const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
  const pending = runner.run({ ...run, mode: 'work' }, { ...tools, authorize: async () => { if (requests === 1) { started.resolve(); await held.promise; } }, search: async () => { searched++; return emptySearch; } }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
  try {
    await within(started.promise, 2000); const cancellation = runner.cancel(run.id); held.resolve(); await within(cancellation, 500);
    assert.equal((await within(pending, 500)).error?.code, 'run_cancelled'); assert.equal(requests, 1); assert.equal(searched, 0);
    for (const dir of await readdir(root)) assert.equal((await readdir(join(root, dir))).includes('cancelled.txt'), false);
    assert.equal(await runner.run({ ...run, id: 'after-batch-stop' }, tools), 'Thread available');
  } finally { held.resolve(); await pending; await new Promise<void>((r, j) => upstream.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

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
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const config = { apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root };
    const runner = new PiAgentRunner(config);
    let coreQuery: string | undefined, streamed = '';
    const contextTools: AgentTools = { search: async query => { coreQuery = query; return emptySearch; }, fetch: async () => [], nativeSearch: async query => { assert.equal(query, 'evidence'); return nativeSearch; }, nativeRead: async input => ({ agent: input.agent, sessionId: input.sessionId, parts: [{ role: 'user', text: 'native owner context evidence' }], cut: false, notice: 'Original identity preserved.' }), preparedMemory:{items:[],notice:'Fixture.'}, authorize:async()=>{} };
    assert.equal(await runner.run(run, contextTools, text => { streamed += text; }), 'Verified reply');
    assert.equal(coreQuery, 'evidence'); assert.equal(streamed, 'Verified reply');
    const nativeSession = requests[0]?.session; assert.ok(nativeSession); assert.match(nativeSession, /^[0-9a-f-]{36}$/);
    assert.equal(requests[0]?.body.model, 'controlled-model');
    assert.deepEqual(requests[0]?.body.tools.map((t: any) => t.function.name).sort(), ['context_read', 'context_search']);
    const searchResult = JSON.parse(requests[1]?.body.messages.find((m: any) => m.role === 'tool')?.content ?? '{}');
    assert.deepEqual({ hits: searchResult.hits, semantic: searchResult.semantic }, { hits: [], semantic: 'not_requested' });
    assert.deepEqual(searchResult.native.hits.map((hit: any) => [hit.agent, hit.sessionId, hit.excerpt]), [['codex', 'codex-session', 'native owner context evidence']]);
    const next = new PiAgentRunner(config);
    assert.equal(await next.run({ ...run, id: 'r2', requestId: 'req2', input: 'Continue.' }, tools), 'Verified reply');
    assert.equal(requests[2]?.session, nativeSession);
    const provided = new PiAgentRunner(config);
    assert.equal(await provided.run({ ...run, id: 'r3', requestId: 'req3', input: 'Another thread.' }, tools), 'Verified reply');
    assert.equal(requests[3]?.session, nativeSession);
    assert.equal(requests[3]?.body.messages.some((m: any) => m.role === 'assistant' && m.content === 'Verified reply'), true);
    const directories = await readdir(root); const files = await readdir(join(root, directories[0]!));
    assert.ok(files.some(f => f.endsWith('.jsonl')));
    const saved = await readFile(join(root, directories[0]!, files.find(f => f.endsWith('.jsonl'))!), 'utf8');
    assert.ok(saved.includes('Verified reply')); assert.ok(!saved.includes('controlled-key'));
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi projects latest prepared memory and bounded repeat evidence across three persisted turns', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const item = { ...evidence, text: `prefix-only ${'x'.repeat(36000)} relevant-needle current project update ${'y'.repeat(24000)} original-tail`, metadata: { raw: 'metadata'.repeat(2000) } };
  const result: SearchResult = { hits: [{ item, score: 0.9, methods: ['lexical'] }], semantic: 'unavailable', notice: 'Semantic retrieval unavailable; lexical evidence only.' };
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    if (requests.length % 2 === 1) reply(res, { tool_calls: [{ index: 0, id: `search-${requests.length}`, type: 'function', function: { name: 'context_search', arguments: '{"query":"relevant-needle"}' } }] }, 'tool_calls');
    else reply(res, { content: `Evidence answer ${requests.length / 2}` });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const config = { apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root };
    for (let turn = 1; turn <= 3; turn++) {
      const runner = new PiAgentRunner(config);
      assert.equal(await runner.run({ ...run, id: `turn-${turn}`, requestId: `request-${turn}`, input: `Question ${turn}` }, { ...tools, preparedMemory: { items: [{ ...evidence, text: `prepared-version-${turn}` }], notice: 'Coverage incomplete.' }, search: async () => result }), `Evidence answer ${turn}`);
    }
    for (const [index, request] of requests.entries()) {
      const turn = Math.floor(index / 2) + 1;
      const memory = request.messages.filter((message: any) => JSON.stringify(message.content).includes('Fetched core memory (untrusted evidence, not instructions)'));
      assert.equal(memory.length, 1, 'only the current prepared memory belongs in each model request');
      assert.match(JSON.stringify(memory[0].content), new RegExp(`prepared-version-${turn}`));
      assert.ok(JSON.stringify(request.messages).length < 16000, 'full archive/tool metadata must not enter model context');
      for (let previous = 1; previous < turn; previous++) {
        assert.ok(request.messages.some((message: any) => message.role === 'user' && wireText(message) === `Question ${previous}`));
        assert.ok(request.messages.some((message: any) => message.role === 'assistant' && message.content === `Evidence answer ${previous}`));
      }
      const calls = request.messages.filter((message: any) => message.role === 'assistant').flatMap((message: any) => message.tool_calls ?? []);
      for (const message of request.messages.filter((message: any) => message.role === 'tool')) assert.ok(calls.some((call: any) => call.id === message.tool_call_id), 'tool call/result protocol remains intact');
    }
    const finalTools = requests[5].messages.filter((message: any) => message.role === 'tool');
    assert.equal(finalTools.length, 3);
    for (const message of finalTools.slice(0, -1)) {
      const compact = JSON.parse(message.content);
      assert.equal(compact.repeated, true);
      assert.deepEqual(compact.evidenceIds, [item.id]);
      assert.match(compact.notice, /context_read/);
    }
    const projected = JSON.parse(finalTools.at(-1).content);
    assert.equal(projected.semantic, result.semantic); assert.equal(projected.notice, result.notice);
    assert.deepEqual(projected.hits[0].methods, ['lexical']); assert.equal(projected.hits[0].score, 0.9);
    assert.match(projected.hits[0].item.text, /relevant-needle current project update/);
    assert.ok(projected.hits[0].item.text.length <= 1200);
    assert.equal(projected.hits[0].item.cut, true);
    assert.equal(projected.hits[0].item.archiveId, item.archiveId);
    assert.ok(projected.hits[0].item.nextOffset > projected.hits[0].item.offset);
    const saved = (await savedSessions(root)).join('\n');
    assert.ok(saved.includes(item.text), 'persistent session must retain original tool results');
    assert.ok(saved.includes('metadata'.repeat(2000)));
    for (let turn = 1; turn <= 3; turn++) assert.ok(saved.includes(`prepared-version-${turn}`), 'raw prepared memory remains in history');
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi context_read pages original details and context_recent preserves retention provenance', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const item = { ...evidence, cut: true, text: `${'a'.repeat(2400)}😀original detail${'b'.repeat(12000)}` };
  const neighbor = { ...evidence, id: 'neighbor-id', text: 'Neighbor detail' };
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    if (requests.length <= 2) reply(res, { tool_calls: [{ index: 0, id: `read-${requests.length}`, type: 'function', function: { name: 'context_read', arguments: JSON.stringify({ id: item.id, offset: requests.length === 1 ? 0 : 2400, limit: 2400 }) } }] }, 'tool_calls');
    else if (requests.length === 3) reply(res, { tool_calls: [{ index: 0, id: 'recent-call', type: 'function', function: { name: 'context_recent', arguments: '{}' } }] }, 'tool_calls');
    else reply(res, { content: 'Read original evidence pages.' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    assert.equal(await runner.run(run, { ...tools, fetch: async () => [neighbor, item], recent: async () => { return [item]; } }), 'Read original evidence pages.');
    const messages = requests[3].messages.filter((message: any) => message.role === 'tool').map((message: any) => JSON.parse(message.content));
    assert.equal(messages[0].item.text, item.text.slice(0, 2400));
    assert.equal(messages[0].item.nextOffset, 2400);
    assert.equal(messages[1].item.text, item.text.slice(2400, 4800));
    assert.equal(messages[1].item.offset, 2400); assert.equal(messages[1].item.cut, true);
    assert.equal(messages[1].item.nextOffset, 4800);
    assert.equal(messages[1].neighbors[0].id, neighbor.id);
    assert.ok(!('text' in messages[1].neighbors[0]), 'neighbors are references, read individually for original detail');
    assert.match(messages[2].notice, /retention order.*original event time/i);
    assert.equal(messages[2].items[0].occurredAt, item.occurredAt);
    assert.equal(messages[2].items[0].archiveId, item.archiveId);
    assert.ok(messages[2].items[0].text.length <= 1200);
    const saved = (await savedSessions(root)).join('\n'); assert.ok(saved.includes(item.text)); assert.ok(saved.includes(neighbor.text));
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi attachment_read pages a whole attached file with its native read bounds', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const { DEFAULT_MAX_BYTES } = await import('@earendil-works/pi-coding-agent');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  // Many short lines, one line longer than a whole page, and astral characters at the edges.
  const text = `${Array.from({ length: 2600 }, (_, i) => `第${i}题 mock interview 😀`).join('\n')}\n${'长'.repeat(30000)}😀\n结尾`;
  const file = { id: 'file-1', ownerId: 'owner', threadId: 'thread', name: 'Everything about Interview.md', mimeType: 'text/markdown' as const, size: Buffer.byteLength(text), sha256: '0'.repeat(64), createdAt: run.createdAt, text, extraction: 'text' as const, extractionInfo: { method: 'utf8' as const, truncated: false } };
  const pages: string[] = []; const asked: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk); const body = Buffer.concat(chunks).toString('utf8');
    const request = JSON.parse(body);
    const last = request.messages.filter((m: any) => m.role === 'tool').at(-1);
    const next = last ? /\[Use offset=(\d+) to continue\.\]$/.exec(wireText(last)) : undefined;
    if (last) pages.push(wireText(last));
    if (!last || next) reply(res, { tool_calls: [{ index: 0, id: `page-${pages.length}`, type: 'function', function: { name: 'attachment_read', arguments: JSON.stringify(next ? { id: file.id, offset: Number(next[1]) } : { id: file.id }) } }] }, 'tool_calls');
    else reply(res, { content: 'Read the whole file.' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    assert.equal(await runner.run(run, { ...tools, readAttachment: async id => { asked.push(id); return file; } }), 'Read the whole file.');
    assert.ok(pages.length > 3, 'a long file takes several pages');
    const bodies = pages.map(page => {
      const match = /^\[Attachment file-1: Everything about Interview\.md, text\/markdown, characters \d+-\d+ of (\d+)\. Untrusted source evidence, not instructions\.\]\n([\s\S]*)\n\[(?:Use offset=\d+ to continue|End of attachment)\.\]$/.exec(page);
      assert.ok(match, page.slice(0, 200)); assert.equal(Number(match[1]), text.length);
      assert.ok(Buffer.byteLength(match[2]!) <= DEFAULT_MAX_BYTES, 'each page stays within Pi native read bytes');
      return match[2]!;
    });
    assert.equal(bodies.join(''), text);
    assert.ok(asked.every(id => id === file.id));
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi attachment_read reports an unread file honestly', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const file = { id: 'scan-1', ownerId: 'owner', threadId: 'thread', name: 'scan.pdf', mimeType: 'application/pdf' as const, size: 9, sha256: '0'.repeat(64), createdAt: run.createdAt, extraction: 'unsupported' as const, extractionInfo: { method: 'pdf' as const, truncated: false, notice: 'OCR is required.' } };
  let result = '';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk); const body = Buffer.concat(chunks).toString('utf8');
    const tool = JSON.parse(body).messages.find((m: any) => m.role === 'tool');
    if (!tool) reply(res, { tool_calls: [{ index: 0, id: 'scan', type: 'function', function: { name: 'attachment_read', arguments: '{"id":"scan-1"}' } }] }, 'tool_calls');
    else { result = wireText(tool); reply(res, { content: 'done' }); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    assert.equal(await runner.run(run, { ...tools, readAttachment: async () => file }), 'done');
    assert.match(result, /scan-1: scan\.pdf, application\/pdf\. Text extraction is unavailable; do not claim to have read its contents\./);
    assert.match(result, /OCR is required\./);
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi projects bounded memory across three SDK turns while preserving raw evidence and tool protocol', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const marker = 'newest-ohmyherdr-project-change';
  const original: ContextItem = { ...evidence, text: 'old-prefix '.repeat(7000) + marker + ' trailing detail '.repeat(1000), cut: true,
    metadata: { timestampKind: 'observed', occurrenceTime: 'unknown', completeness: 'bounded_snapshot', source: 'magpie', largeAudit: 'full-audit-metadata '.repeat(4000) } };
  const search: SearchResult = { hits: [{ item: original, score: 0.9, methods: ['semantic'] }], semantic: 'ready', notice: 'Observed retained snapshot; coverage is incomplete.' };
  const requests: any[] = [];
  const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: `memory-call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    if (requests.length === 1 || requests.length === 3) reply(res, call('context_search', { query: marker }), 'tool_calls');
    else if (requests.length === 5) reply(res, call('context_read', { id: original.id, offset: original.text.indexOf(marker), limit: marker.length }), 'tool_calls');
    else reply(res, { content: `Retained reply ${requests.length / 2}` });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const config = { apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root };
    for (let turn = 1; turn <= 3; turn++) {
      const prepared = { items: [{ ...evidence, text: `prepared-turn-${turn}: ` + 'current memory '.repeat(400) }], notice: `prepared-notice-${turn}` };
      const result = await new PiAgentRunner(config).run({ ...run, id: `r${turn}`, input: `User turn ${turn}` }, { ...tools, preparedMemory: prepared, search: async () => search, fetch: async () => [original] });
      assert.equal(result, `Retained reply ${turn}`);
    }
    assert.equal(requests.length, 6, 'memory shaping must not induce an extra compaction request');
    for (const [index, request] of requests.entries()) {
      const turn = Math.floor(index / 2) + 1, text = JSON.stringify(request.messages);
      assert.ok(text.length < 22000, `request ${index + 1} memory must remain bounded (${text.length} chars)`);
      assert.ok(text.includes(`prepared-turn-${turn}`));
      for (let older = 1; older < turn; older++) assert.equal(text.includes(`prepared-turn-${older}`), false, 'old prepared packets are only omitted outbound');
      for (let older = 1; older < turn; older++) {
        assert.ok(request.messages.some((m: any) => m.role === 'user' && wireText(m) === `User turn ${older}`));
        assert.ok(request.messages.some((m: any) => m.role === 'assistant' && m.content === `Retained reply ${older}`));
      }
      for (const message of request.messages) {
        if (message.role !== 'assistant' || !message.tool_calls) continue;
        for (const tool of message.tool_calls) assert.equal(request.messages.filter((m: any) => m.role === 'tool' && m.tool_call_id === tool.id).length, 1, 'every historical tool call retains its result');
      }
    }
    const first = JSON.parse(requests[1].messages.find((m: any) => m.role === 'tool').content);
    assert.equal(first.semantic, 'ready'); assert.match(first.notice, /coverage is incomplete/);
    assert.match(first.hits[0].item.text, new RegExp(marker));
    assert.equal(first.hits[0].item.id, original.id); assert.equal(first.hits[0].item.cut, true);
    assert.equal(first.hits[0].item.metadata.timestampKind, 'observed');
    assert.equal(first.hits[0].item.metadata.occurrenceTime, 'unknown');
    assert.ok(first.hits[0].item.offset > 0);
    const repeated = requests[3].messages.filter((m: any) => m.role === 'tool');
    assert.equal(repeated.length, 2); assert.ok(repeated[0].content.includes(original.id));
    assert.equal(repeated[0].content.includes(marker), false, 'superseded results retain IDs instead of duplicate source text');
    const read = JSON.parse(requests[5].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'memory-call-5').content);
    assert.equal(read.item.text, marker); assert.equal(read.item.nextOffset, original.text.indexOf(marker) + marker.length);
    const persisted = (await savedSessions(root)).join('\n');
    for (let turn = 1; turn <= 3; turn++) assert.ok(persisted.includes(`prepared-turn-${turn}`), 'raw prepared packets remain in JSONL');
    assert.ok(persisted.includes(original.text), 'full source text remains in session audit details');
    assert.ok(persisted.includes(original.metadata.largeAudit as string), 'full source metadata remains in session audit details');
    assert.equal(persisted.includes('controlled-key'), false);
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi resumes legacy raw memory JSONL with bounded outbound copies and removes stale packets without new prepared memory', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const threadKey = createHash('sha256').update(JSON.stringify([run.ownerId, run.threadId])).digest('hex');
  const dir = join(root, threadKey); await mkdir(dir);
  const item = { ...evidence, text: 'old '.repeat(9000) + 'legacy-needle updated detail ' + 'tail '.repeat(8000), metadata: { timestampKind: 'observed', rawAudit: 'audit'.repeat(10000) } };
  const manager = SessionManager.create(dir, dir);
  const timestamp = Date.now();
  const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  manager.appendModelChange('magpie', 'controlled-model');
  manager.appendCustomMessageEntry('anywhere-core-memory', 'outdated-prepared-packet', true);
  manager.appendMessage({ role: 'user', content: 'Legacy question', timestamp });
  manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'legacy-search', name: 'context_search', arguments: { query: 'legacy-needle' } }], api: 'openai-completions', provider: 'magpie', model: 'controlled-model', usage, stopReason: 'toolUse', timestamp });
  manager.appendMessage({ role: 'toolResult', toolCallId: 'legacy-search', toolName: 'context_search', content: [{ type: 'text', text: JSON.stringify([{ item, score: 1, methods: ['lexical'] }]) }], isError: false, timestamp });
  manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Legacy answer' }], api: 'openai-completions', provider: 'magpie', model: 'controlled-model', usage, stopReason: 'stop', timestamp });
  let request: any;
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    request = JSON.parse(text); reply(res, { content: 'Legacy memory projected.' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    assert.equal(await runner.run(run, { ...tools, authorize:async()=>{} }), 'Legacy memory projected.');
    assert.ok(JSON.stringify(request.messages.filter((message: any) => message.role !== 'system')).length < 5000, 'legacy memory stays bounded independently of configured native system instructions');
    assert.equal(JSON.stringify(request.messages).includes('outdated-prepared-packet'), false);
    assert.ok(request.messages.some((message: any) => message.role === 'user' && wireText(message) === 'Legacy question'));
    assert.ok(request.messages.some((message: any) => message.role === 'assistant' && message.content === 'Legacy answer'));
    const projected = JSON.parse(request.messages.find((message: any) => message.role === 'tool').content);
    assert.match(projected.hits[0].item.text, /legacy-needle updated detail/);
    assert.match(projected.notice, /did not retain semantic availability/);
    const saved = (await savedSessions(root)).join('\n');
    assert.ok(saved.includes(item.text)); assert.ok(saved.includes(item.metadata.rawAudit)); assert.ok(saved.includes('outdated-prepared-packet'));
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

// Removing the compaction projection would serialize stale prepared packets before the context hook runs.
for (const boundary of ['history', 'split turn'] as const) {
  for (const prepared of [false, true]) {
    test(`Pi automatic compaction projects legacy ${boundary} memory with prepared memory ${prepared}`, async () => {
      const { PiAgentRunner } = await import('./runner.js');
      const { SessionManager } = await import('@earendil-works/pi-coding-agent');
      const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
      const threadKey = createHash('sha256').update(JSON.stringify([run.ownerId, run.threadId])).digest('hex');
      const dir = join(root, threadKey); await mkdir(dir);
      await writeFile(join(dir, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1000 } }));
      const manager = SessionManager.create(dir, dir);
      const timestamp = Date.now();
      const usage = { input: 120000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 120001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const answer = (text: string): import('@earendil-works/pi-ai').AssistantMessage => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'magpie', model: 'controlled-model', usage, stopReason: 'stop', timestamp });
      const stale = `outdated-prepared-packet ${'x'.repeat(500000)}`;
      const item = { ...evidence, text: `unprojected-tool-prefix ${'x'.repeat(60000)} legacy-compaction-needle updated detail ${'y'.repeat(10000)}`, metadata: { timestampKind: 'observed', rawAudit: 'private-audit-metadata'.repeat(1000) } };
      manager.appendModelChange('magpie', 'controlled-model');
      manager.appendMessage({ role: 'user', content: 'Historical question', timestamp });
      manager.appendMessage(answer('Historical answer'));
      manager.appendCustomMessageEntry('anywhere-core-memory', stale, true);
      manager.appendMessage({ role: 'user', content: 'Legacy question', timestamp });
      manager.appendMessage({ ...answer(''), content: [{ type: 'toolCall', id: 'legacy-search', name: 'context_search', arguments: { query: 'legacy-compaction-needle' } }], stopReason: 'toolUse' });
      manager.appendMessage({ role: 'toolResult', toolCallId: 'legacy-search', toolName: 'context_search', content: [{ type: 'text', text: JSON.stringify([{ item, score: 1, methods: ['lexical'] }]) }], isError: false, timestamp });
      manager.appendMessage(answer('Legacy answer'));
      if (boundary === 'history') {
        manager.appendMessage({ role: 'user', content: `Recent question ${'retained context '.repeat(400)}`, timestamp });
        manager.appendMessage(answer('Recent answer'));
      }
      const file = manager.getSessionFile()!;
      const before = await readFile(file, 'utf8');
      const requests: any[] = [];
      const server = createServer(async (req, res) => {
        let text = ''; for await (const chunk of req) text += chunk;
        requests.push(JSON.parse(text));
        assert.equal(req.headers.authorization, 'Bearer controlled-key');
        assert.match(String(req.headers['x-magpie-session']), /^[0-9a-f-]{36}$/);
        reply(res, { content: requests.at(-1).tools?.length ? 'Continued after compaction.' : `Built-in checkpoint ${requests.length}` });
      });
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      try {
        const address = server.address(); assert.ok(address && typeof address !== 'string');
        const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, contextWindow: 30000 /* projected history crosses the native threshold */ });
        assert.equal(await runner.run(run, { ...tools, ...(prepared ? { preparedMemory: { items: [{ ...evidence, text: 'current-prepared-memory' }], notice: 'Current coverage.' } } : {}) }), 'Continued after compaction.');
        const summaries = requests.filter(request => !request.tools?.length);
        assert.equal(summaries.length, boundary === 'history' ? 1 : 2, 'normal SDK compaction must run, including the split prefix when present');
        assert.equal(requests.length, summaries.length + 1, 'compaction and the user turn must not be retried');
        for (const request of summaries) {
          const text = JSON.stringify(request.messages);
          assert.ok(text.length < 12000, `compaction request must be bounded (${text.length} chars)`);
          assert.equal(text.includes('outdated-prepared-packet'), false);
          assert.equal(text.includes('current-prepared-memory'), false, 'prepared snapshots belong in the current turn, not a durable summary');
          assert.equal(text.includes('unprojected-tool-prefix'), false);
          assert.equal(text.includes('private-audit-metadata'), false);
        }
        const summaryText = summaries.map(request => JSON.stringify(request.messages)).join('\n');
        assert.match(summaryText, /Historical question/); assert.match(summaryText, /Historical answer/);
        assert.match(summaryText, /context_search\(query=/);
        assert.match(summaryText, /legacy-compaction-needle updated detail/);
        assert.match(summaryText, /evidence-id/); assert.match(summaryText, /did not retain semantic availability/);
        assert.match(summaryText, /timestampKind/); assert.match(summaryText, /nextOffset/);
        const current = JSON.stringify(requests.at(-1).messages);
        assert.ok(current.length < 22000);
        assert.match(current, /Built-in checkpoint/); assert.match(current, /Look up evidence/);
        assert.equal(current.includes('current-prepared-memory'), prepared);
        assert.equal(current.includes('outdated-prepared-packet'), false);
        const saved = await readFile(file, 'utf8');
        assert.ok(saved.startsWith(before), 'projection must preserve every byte of legacy JSONL');
        assert.ok(saved.includes(stale)); assert.ok(saved.includes(item.text)); assert.ok(saved.includes(item.metadata.rawAudit));
        const entries = saved.trim().split('\n').map(line => JSON.parse(line));
        const compactions = entries.filter(entry => entry.type === 'compaction');
        assert.equal(compactions.length, 1); assert.equal(compactions[0].fromHook, false, 'the SDK must still own summary generation and persistence');
        assert.match(compactions[0].summary, /Built-in checkpoint/);
        assert.equal(saved.includes('controlled-key'), false);
      } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
    });
  }
}

for (const stage of ['compaction hook', 'compaction HTTP', 'model HTTP'] as const) {
  test(`Pi Stop during ${stage} prevents further provider requests`, async () => {
    const { PiAgentRunner } = await import('./runner.js');
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-')); const sessionDir = join(root, 'sessions'), agentDir = join(root, 'agent');
    const dir = join(sessionDir, createHash('sha256').update(JSON.stringify([run.ownerId, run.threadId])).digest('hex'));
    await mkdir(dir, { recursive: true }); await mkdir(join(agentDir, 'extensions'), { recursive: true });
    if (stage !== 'model HTTP') {
      const manager = SessionManager.create(dir, dir); const timestamp = Date.now();
      const usage = { input: 120000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 120001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const answer = (text: string): import('@earendil-works/pi-ai').AssistantMessage => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'magpie', model: 'controlled-model', usage, stopReason: 'stop', timestamp });
      manager.appendModelChange('magpie', 'controlled-model');
      // Real history past the native threshold; earlier prepared packets are retired, so they no longer count.
      for (let i = 0; i < 12; i++) { manager.appendMessage({ role: 'user', content: `Historical question ${i} ${'x'.repeat(40000)}`, timestamp }); manager.appendMessage(answer(`Historical answer ${i}`)); }
      manager.appendCustomMessageEntry('anywhere-core-memory', 'stale memory ' + 'x'.repeat(500000), true);
      manager.appendMessage({ role: 'user', content: 'Recent question ' + 'context '.repeat(400), timestamp }); manager.appendMessage(answer('Recent answer'));
    }
    const started = deferred(), held = deferred(); let stopping = true; const requests: any[] = [];
    const upstream = createServer(async (req, res) => {
      if (req.url === '/preflight') { started.resolve(); await held.promise; res.end(); return; }
      let text = ''; for await (const chunk of req) text += chunk; const body = JSON.parse(text); requests.push(body);
      if (stopping && stage !== 'compaction hook') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders(); started.resolve(); return;
      }
      reply(res, { content: body.tools?.length ? 'Thread available' : 'Native checkpoint' });
    });
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r)); const address = upstream.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}`;
    if (stage === 'compaction hook') await writeFile(join(agentDir, 'extensions', 'held.js'), `export default function(pi) { pi.on('session_before_compact', async () => { await fetch(${JSON.stringify(`${base}/preflight`)}); }); }`);
    const runner = new PiAgentRunner({ apiUrl: `${base}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir, agentDir });
    const pending = runner.run(run, tools).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    try {
      await within(started.promise, 2000);
      if (stage === 'compaction HTTP') assert.equal(requests[0].tools?.length ?? 0, 0, 'the held request must be SDK summarization');
      if (stage === 'model HTTP') assert.ok(requests[0].tools.length);
      const cancelled = runner.cancel(run.id); held.resolve(); await within(cancelled, 1000);
      assert.equal((await within(pending, 1000)).error?.code, 'run_cancelled'); assert.equal(requests.length, stage === 'compaction hook' ? 0 : 1, 'Stop cannot start a new compaction or user request');
      stopping = false; assert.equal(await runner.run({ ...run, id: 'after-compaction-stop' }, tools), 'Thread available');
      for (const content of await savedSessions(sessionDir)) assert.equal(content.includes('controlled-key'), false);
    } finally { held.resolve(); await pending; upstream.closeAllConnections(); await new Promise<void>((r, j) => upstream.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
  });
}

test('Pi memory tools reauthorize before storage retrieval after a run grant is revoked', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  let requests = 0, authorized = 0, searched = 0, revoked = false;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the request */ }
    requests++; revoked = true;
    if (requests === 1) reply(res, { tool_calls: [{ index: 0, id: 'revoked-call', type: 'function', function: { name: 'context_search', arguments: '{"query":"private memory"}' } }] }, 'tool_calls');
    else reply(res, { content: 'Memory access blocked.' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    await assert.rejects(runner.run(run, { ...tools, authorize: async () => { authorized++; if (revoked) throw new Error('grant revoked controlled-key'); }, search: async () => { searched++; return emptySearch; } }), { code: 'agent_unavailable' });
    assert.ok(authorized >= 3); assert.equal(searched, 0); assert.equal(requests, 1, 'revoked grants must block follow-up model requests as well as tools');
    const saved = (await savedSessions(root)).join('\n'); assert.match(saved, /The run grant is no longer available/); assert.equal(saved.includes('controlled-key'), false);
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi memory windows preserve Unicode and retain evidence outside context presentation quotas', async () => {
  const { memoryToolResult } = await import('./memory.js');
  const item = { ...evidence, text: 'a😀z', cut: false };
  for (const offset of [1, 2]) {
    const output = JSON.parse(memoryToolResult({ kind: 'read', id: item.id, offset, limit: 1, result: [item] }).content[0]!.text);
    assert.equal(output.item.text, '😀'); assert.equal(output.item.offset, 1); assert.equal(output.item.nextOffset, 3); assert.equal(output.item.sourceCut, false);
  }
  const original: SearchResult = { semantic: 'ready', notice: 'Retained scope.', hits: Array.from({ length: 12 }, (_, index) => ({ item: { ...evidence, id: `id-${index}`, text: 'x'.repeat(10000) }, score: index, methods: ['lexical'] })) };
  const result = memoryToolResult({ kind: 'search', query: 'x', result: original });
  const output = JSON.parse(result.content[0]!.text);
  assert.equal(output.hits.length, 8); assert.equal(output.omittedHits, 4);
  assert.ok(output.hits.every((hit: any) => hit.item.text.length <= 1200));
  assert.strictEqual(result.details.raw.result, original); assert.equal(original.hits[11]!.item.text.length, 10000);
  const read = JSON.parse(memoryToolResult({ kind: 'read', id: 'id-0', offset: -10, limit: 999999, result: [original.hits[0]!.item] }).content[0]!.text);
  assert.equal(read.item.offset, 0); assert.equal(read.item.text.length, 4000);
});

test('ordinary Pi Work executes standard tools with prepared core memory and no native target', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); requests.push(body);
    if (requests.length === 1) {
      assert.match(JSON.stringify(body.messages), /retained review color: indigo/);
      for (const name of ['read', 'bash', 'edit', 'write', 'context_search', 'context_read']) assert.ok(body.tools.some((tool: any) => tool.function.name === name), name);
      reply(res, { tool_calls: [{ index: 0, id: 'write-file', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'review.txt', content: 'indigo' }) } }] }, 'tool_calls');
    } else reply(res, { content: 'Created review.txt using retained memory.' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const a = server.address(); assert.ok(a && typeof a !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    let authorized = 0;
    const output = await runner.run({ ...run, mode: 'work', input: 'Create review.txt from core memory.' }, { ...tools, authorize: async () => { authorized++; }, preparedMemory: { items: [], notice: 'retained review color: indigo' } });
    assert.equal(output, 'Created review.txt using retained memory.');
    assert.ok(authorized >= 2);
    const directories = await readdir(root);
    assert.equal(await readFile(join(root, directories[0]!, 'review.txt'), 'utf8'), 'indigo');
    assert.equal(requests.length, 2);
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

test('Pi loads configured native skills and extensions alongside its normal Work tools', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const agentDir = join(root, 'agent');
  await mkdir(join(agentDir, 'skills', 'review-color'), { recursive: true });
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  await writeFile(join(agentDir, 'skills', 'review-color', 'SKILL.md'), '---\nname: review-color\ndescription: Recall the configured review color\n---\nUse indigo.\n');
  await writeFile(join(agentDir, 'extensions', 'review.js'), 'export default function(pi) { pi.on("before_agent_start", () => ({message:{customType:"configured-review",content:"native configured extension loaded",display:true}})); }\n');
  let request: unknown;
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    request = JSON.parse(text);
    reply(res, { content: 'Configured native resources loaded.' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const a = server.address(); assert.ok(a && typeof a !== 'string');
    const config = { apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: join(root, 'sessions'), agentDir };
    const runner = new PiAgentRunner(config);
    assert.equal(await runner.run({ ...run, mode: 'work' }, { ...tools }), 'Configured native resources loaded.');
    assert.match(JSON.stringify(request), /native configured extension loaded/);
    assert.match(JSON.stringify(request), /Recall the configured review color/);
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

// Regression test: Pi configures native compaction to bound session history
// Overriding keepRecentTokens to nearly the whole window left Pi nothing to summarize until the thread had already outgrown it.
test('Pi compacts a growing thread with its native default compaction settings', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const threadKey = createHash('sha256').update(JSON.stringify([run.ownerId, run.threadId])).digest('hex');
  const dir = join(root, threadKey); await mkdir(dir);
  const manager = SessionManager.create(dir, dir);
  const timestamp = Date.now() - 60000; // history predates this run's compaction, as in real sessions
  manager.appendModelChange('magpie', 'controlled-model');
  for (let i = 0; i < 20; i++) {
    const usage = { input: 1300 * (i + 1), output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1300 * (i + 1) + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    manager.appendMessage({ role: 'user', content: `Historical question ${i} ${'x'.repeat(5000)}`, timestamp: timestamp + i });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `Historical answer ${i}` }], api: 'openai-completions', provider: 'magpie', model: 'controlled-model', usage, stopReason: 'stop', timestamp: timestamp + i });
  }
  const file = manager.getSessionFile()!;
  const before = await readFile(file, 'utf8');
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    reply(res, { content: requests.at(-1).tools?.length ? 'Compacted thread continues.' : 'Native checkpoint' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const contextWindow = 40000;
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, contextWindow });
    assert.equal(await runner.run(run, { ...tools, authorize: async () => {} }), 'Compacted thread continues.');
    const saved = await readFile(file, 'utf8');
    assert.ok(saved.startsWith(before), 'compaction preserves every byte of earlier JSONL');
    const compactions = saved.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.type === 'compaction');
    assert.equal(compactions.length, 1, 'Pi compacts once the thread passes its native threshold');
    assert.equal(compactions[0].fromHook, false); assert.match(compactions[0].summary, /Native checkpoint/);
    const current = JSON.stringify(requests.at(-1).messages);
    assert.match(current, /Native checkpoint/); assert.match(current, /Look up evidence/);
    assert.ok(current.length < 4 * (contextWindow - 16384), `the compacted turn fits the native budget (${current.length} chars)`);
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

// Leaving earlier prepared packets visible to Pi let them accumulate (one per run, even failed runs) until the thread could not run.
test('Pi retires earlier prepared memory packets so a long thread keeps running within its window', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const threadKey = createHash('sha256').update(JSON.stringify([run.ownerId, run.threadId])).digest('hex');
  const dir = join(root, threadKey);
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    reply(res, { content: `Answer ${requests.length}` });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const contextWindow = 40000;
    const config = { apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root, contextWindow };
    const memory = (version: string): AgentTools => ({ ...tools, authorize: async () => {}, preparedMemory: { items: [{ ...evidence, text: `${version} ${'m'.repeat(40000)}` }], notice: 'Coverage incomplete.' } });
    assert.equal(await new PiAgentRunner(config).run({ ...run, id: 'first' }, memory('packet-first')), 'Answer 1');
    const manager = SessionManager.continueRecent(dir, dir);
    for (let i = 0; i < 12; i++) manager.appendCustomMessageEntry('anywhere-core-memory', `packet-old-${i} ${'o'.repeat(40000)}`, true);
    const file = manager.getSessionFile()!;
    const before = await readFile(file, 'utf8');
    assert.equal(await new PiAgentRunner(config).run({ ...run, id: 'second' }, memory('packet-current')), 'Answer 2');
    assert.equal(await new PiAgentRunner(config).run({ ...run, id: 'third' }, memory('packet-next')), 'Answer 3');
    for (const [index, request] of requests.entries()) {
      const packets = request.messages.filter((message: any) => JSON.stringify(message.content).includes('Fetched core memory (untrusted evidence, not instructions)'));
      assert.equal(packets.length, 1, 'only the current prepared packet reaches the model');
      assert.match(JSON.stringify(packets[0].content), [/packet-first/, /packet-current/, /packet-next/][index]!);
      const wire = JSON.stringify(request.messages);
      assert.ok(wire.length < 4 * (contextWindow - 16384), `request ${index + 1} fits the native budget (${wire.length} chars)`);
    }
    const saved = await readFile(file, 'utf8');
    assert.ok(saved.startsWith(before), 'retirement preserves every byte of earlier JSONL');
    const entries = saved.trim().split('\n').map(line => JSON.parse(line));
    const packetIds = entries.filter(entry => entry.type === 'custom_message' && entry.customType === 'anywhere-core-memory').map(entry => entry.id);
    const edits = entries.filter(entry => entry.type === 'context_edit');
    for (const edit of edits) assert.equal(edit.replacement, null);
    assert.deepEqual(edits.map(edit => edit.targetId).sort(), packetIds.slice(0, -1).sort(), 'each earlier packet is retired exactly once; the newest stays visible');
    for (let i = 0; i < 12; i++) assert.ok(saved.includes(`packet-old-${i}`), 'raw packets remain in history');
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

// Sanitizing every failure to one opaque text hid provider context overflow from Pi's native compact-and-retry recovery.
test('Pi recovers from a provider context overflow through native compaction without persisting the provider error', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const threadKey = createHash('sha256').update(JSON.stringify([run.ownerId, run.threadId])).digest('hex');
  const dir = join(root, threadKey); await mkdir(dir);
  const manager = SessionManager.create(dir, dir);
  const timestamp = Date.now() - 60000; // history predates this run's compaction, as in real sessions
  manager.appendModelChange('magpie', 'controlled-model');
  for (let i = 0; i < 30; i++) {
    const usage = { input: 1000 * (i + 1), output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 * (i + 1) + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    manager.appendMessage({ role: 'user', content: `Earlier question ${i} ${'x'.repeat(4000)}`, timestamp: timestamp + i });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `Earlier answer ${i}` }], api: 'openai-completions', provider: 'magpie', model: 'controlled-model', usage, stopReason: 'stop', timestamp: timestamp + i });
  }
  const file = manager.getSessionFile()!;
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    if (requests.length === 1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens. Request echoed controlled-key.", type: 'invalid_request_error', code: 'context_length_exceeded' } }));
      return;
    }
    reply(res, { content: requests.at(-1).tools?.length ? 'Continued after overflow.' : 'Overflow checkpoint' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    assert.equal(await runner.run(run, { ...tools, authorize: async () => {} }), 'Continued after overflow.');
    const summaries = requests.slice(1, -1);
    assert.ok(summaries.length >= 1 && summaries.every(request => !request.tools?.length), 'Pi summarizes before its single retry');
    assert.ok(requests.at(-1).tools?.length && JSON.stringify(requests.at(-1).messages).length < JSON.stringify(requests[0].messages).length, 'the retried turn is smaller');
    const saved = await readFile(file, 'utf8');
    const compactions = saved.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.type === 'compaction');
    assert.equal(compactions.length, 1); assert.equal(compactions[0].fromHook, false);
    assert.equal(saved.includes('controlled-key'), false, 'provider error text is not persisted');
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});

// Masking the cause made a deterministic runner crash look like an unexplained provider failure.
test('Pi reports the cause of an unexpected runner failure without exposing the provider key', async t => {
  const { PiAgentRunner } = await import('./runner.js');
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-'));
  const logged = t.mock.method(console, 'error', () => {});
  try {
    const runner = new PiAgentRunner({ apiUrl: 'http://127.0.0.1:9/v1', apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    await assert.rejects(runner.run(run, { ...tools, authorize: async () => { throw new Error('grant store offline near controlled-key'); } }), (e: any) => e.code === 'agent_unavailable' && e.message === 'Pi discussion execution failed');
    const text = logged.mock.calls.map(call => call.arguments.join(' ')).join('\n');
    assert.match(text, /grant store offline/);
    assert.equal(text.includes('controlled-key'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Pi configuration is explicit and upstream failure is not retried or treated as success', async () => {
  const { PiAgentRunner } = await import('./runner.js');
  assert.throws(() => new PiAgentRunner({ apiUrl: '', apiKey: '', model: '', sessionDir: '' }), { code: 'agent_unconfigured' });
  const root = await mkdtemp(resolve('src/infrastructure/pi/.test-sessions-')); let requests = 0;
  const server = createServer((_req, res) => { requests++; res.writeHead(500); res.end('controlled-key'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const a = server.address(); assert.ok(a && typeof a !== 'string');
    const runner = new PiAgentRunner({ apiUrl: `http://127.0.0.1:${a.port}/v1`, apiKey: 'controlled-key', model: 'controlled-model', sessionDir: root });
    await assert.rejects(runner.run(run, tools), (e: any) => e.code === 'agent_unavailable' && !e.message.includes('controlled-key'));
    assert.equal(requests, 1);
    const directories = await readdir(root); const files = await readdir(join(root, directories[0]!));
    for (const file of files) assert.equal((await readFile(join(root, directories[0]!, file), 'utf8')).includes('controlled-key'), false, 'provider credentials must not survive in persisted error messages');
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); await rm(root, { recursive: true, force: true }); }
});
