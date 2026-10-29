import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AnywhereClient } from '../client/index.js';

const stamp = '2026-10-14T00:00:00.000Z';
const item = { id: 'evidence', ownerId: 'owner', threadId: 'thread', sourceId: 'source', nativeSessionId: 'native', archiveId: 'archive', role: 'user', text: 'phone idea', occurredAt: stamp, sequence: 5, cut: false, metadata: {} };
async function withApi(action: (client: AnywhereClient, calls: Array<{ path: string; body: any }>, baseUrl: string) => Promise<void>) {
  const calls: Array<{ path: string; body: any }> = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer mcp-private-token');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined; calls.push({ path: req.url!, body });
    if (req.url?.includes('denied')) { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Grant required' } })); return; }
    const value = req.url === '/api/context/search' ? { hits: [{ item, score: 1, methods: ['lexical'] }], semantic: 'not_requested' }
      : req.url?.startsWith('/api/context/catchup') ? { items: [item], cursor: 5, hasMore: false }
      : req.url === '/api/context/ack' ? { cursor: body.through }
      : req.url?.includes('elsewhere') ? [{ ...item, id: 'elsewhere', threadId: 'another-thread' }] : [item];
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string'); const baseUrl = `http://127.0.0.1:${address.port}`;
  try { await action(new AnywhereClient({ baseUrl, token: 'mcp-private-token' }), calls, baseUrl); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test('MCP exposes owner-wide evidence retrieval and explicit acknowledgments over SDK transport', async () => {
  const modulePath = './mcp.js'; const module = await import(modulePath).catch(() => undefined);
  assert.equal(typeof module?.createMcpServer, 'function', 'MCP server exists');
  await withApi(async (api, calls) => {
    const server = module.createMcpServer(api, 'native');
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport); await client.connect(clientTransport);
    try {
      const tools = await client.listTools(); assert.deepEqual(tools.tools.map(t => t.name).sort(), ['anywhere_ack', 'anywhere_catchup', 'anywhere_fetch', 'anywhere_search', 'anywhere_status']);
      const searched = await client.callTool({ name: 'anywhere_search', arguments: { query: 'phone idea', mode: 'lexical' } });
      assert.equal(searched.isError, undefined); assert.deepEqual((searched.structuredContent as any).hits[0].item, item);
      await client.callTool({ name: 'anywhere_fetch', arguments: { id: 'evidence', neighbors: 0 } });
      const catchup = await client.callTool({ name: 'anywhere_catchup', arguments: {} }); assert.equal((catchup.structuredContent as any).cursor, 5);
      assert(!calls.some(call => call.path === '/api/context/ack'));
      await client.callTool({ name: 'anywhere_ack', arguments: { through: 5 } });
      await client.callTool({ name: 'anywhere_status', arguments: {} });
      assert.deepEqual(calls[0]?.body, { query: 'phone idea', limit: 12, mode: 'lexical' });
      assert.deepEqual(calls[3]?.body, { consumer: 'native', through: 5 });
      const elsewhere = await client.callTool({ name: 'anywhere_fetch', arguments: { id: 'elsewhere' } });
      assert.equal(elsewhere.isError, undefined); assert.equal((elsewhere.structuredContent as any).items[0].threadId, 'another-thread', 'evidence from any conversation of the owner is returned intact');
      const denied = await client.callTool({ name: 'anywhere_fetch', arguments: { id: 'denied' } });
      assert.equal(denied.isError, true); assert(!JSON.stringify(denied).includes('phone idea')); assert(JSON.stringify(denied).includes('FORBIDDEN'));
      const before = calls.length;
      const removedSelector = await client.callTool({ name: 'anywhere_search', arguments: { query: 'x', projectId: 'foreign' } });
      assert.equal(removedSelector.isError, true); assert.equal(calls.length, before, 'a removed project selector never leaves the process');
    } finally { await client.close(); await server.close(); }
  });
});

test('actual MCP stdio executable emits only protocol JSON and shuts down on EOF', async () => {
  await withApi(async (_api, _calls, baseUrl) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'mcp', '--consumer', 'native'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), env: { PATH: process.env.PATH, ANYWHERE_URL: baseUrl, ANYWHERE_TOKEN: 'mcp-private-token' },
    });
    let stdout = ''; let stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    const exited = new Promise<number | null>(resolve => child.on('close', resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('MCP initialization timed out')); }, 3000);
      child.stdout.on('data', () => { if (stdout.includes('\n')) { clearTimeout(timer); resolve(); } });
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
    child.stdin.end(); assert.equal(await exited, 0, stderr); assert.equal(stderr, '');
    const lines = stdout.trim().split('\n').map(line => JSON.parse(line)); assert.equal(lines[0].id, 1); assert.equal(lines[0].result.serverInfo.name, 'anywhere'); assert(!stdout.includes('mcp-private-token'));
  });
});
