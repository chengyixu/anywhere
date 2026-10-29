import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createServer, type RequestListener } from 'node:http';
import { test } from 'node:test';
import { MagpieHistoryReader } from './history.js';
import { HistoryAdoptInputSchema, HistoryInventorySchema, HistorySessionSchema } from '../../contracts/history.js';

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}`, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}
const session = {
  agent: 'pi', id: 'existing:gateway-session', gateway: true, read_only: true,
  cwd: '', title: 'Project planning', start: '2026-10-14T10:00:00Z', last: '2026-10-15T12:00:00.123456789Z',
  models: [], cost: 0, unpriced: 0, resume: '', path: '', transcript: true,
};
const native = { ...session, id: 'native-session', gateway: undefined, path: '~/sessions/native.jsonl', cwd: '/work/project', title: 'Native planning' };
const config = (adminUrl: string) => ({ adminUrl, adminKey: 'private-admin' });
const invalid = { code: 'history_invalid', status: 502 };
const unavailable = { code: 'history_unavailable', status: 503 };

test('history lists only safe metadata through the official native cookie endpoints', async () => {
  const requests: string[] = [];
  const server = await serve((req, res) => {
    requests.push(req.url!);
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, undefined);
    assert.match(req.headers.cookie ?? '', /^magpie_web_\d+=private-admin$/);
    assert.equal(req.headers.accept, 'application/json');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/sessions?limit=5000') {
      res.end(JSON.stringify({ terminal: false, dirs: ['/private-admin'], sessions: [
        { ...session, key: 'untrusted-key', source: 'native', body: 'secret transcript', adminKey: 'private-admin' }, native,
        { ...session, id: 'unknown', gateway: undefined, path: '', last: '0001-01-01T00:00:00Z' },
        { ...native, id: 'trashed', path: '/users/user/.trash/session.jsonl' },
        { ...native, id: 'windows-trash', path: 'C:\\Users\\user\\.Trash\\session.jsonl' },
      ] }));
    } else if (req.url === '/api/sessions/manage?agent=pi') {
      res.end(JSON.stringify({ agent: 'pi', agents: [], terminal: false, recording: false, recorded: true,
        sessions: [{ ...session, size: 0, deletable: true, parts: [{ text: 'secret transcript' }] }, { ...native, size: 99999 }],
        trash: [{ ...session, id: 'never-include-trash' }], trashDir: '/private-admin',
      }));
    } else { res.writeHead(404); res.end(); }
  });
  try {
    const reader = new MagpieHistoryReader(config(server.url));
    const result = await reader.list();
    assert.deepEqual(result, { sessions: [
      { agent: 'pi', id: 'existing:gateway-session', key: 'pi:existing:gateway-session', source: 'gateway', cwd: '', title: 'Project planning', updatedAt: '2026-10-15T12:00:00.123456789Z', recording: false, retainedTextBytes: 0 },
      { agent: 'pi', id: 'native-session', key: 'pi:native-session', source: 'native', cwd: '/work/project', title: 'Native planning', updatedAt: '2026-10-15T12:00:00.123456789Z' },
      { agent: 'pi', id: 'unknown', key: 'pi:unknown', source: 'unknown', cwd: '', title: 'Project planning' },
    ], limit: 5000, possiblyTruncated: false });
    assert.equal(HistoryInventorySchema.safeParse(result).success, true);
    assert.deepEqual(requests, ['/api/sessions?limit=5000', '/api/sessions/manage?agent=pi']);
    for (const text of [JSON.stringify(result), JSON.stringify(reader), inspect(reader, { showHidden: true })]) {
      assert.doesNotMatch(text, /private-admin|secret transcript|never-include-trash|untrusted-key/);
    }
  } finally { await server.close(); }
});

test('Magpie context search spans exact retained gateway identities and reads original session transcript', async () => {
  const requests: string[] = [];
  const agents = ['claude', 'codex', 'pi'];
  const server = await serve((req, res) => {
    requests.push(req.url!);
    assert.equal(req.method, 'GET'); assert.equal(req.headers.authorization, undefined);
    assert.match(req.headers.cookie ?? '', /^magpie_web_\d+=private-admin$/);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/sessions?limit=5000') res.end(JSON.stringify({ sessions: agents.map(agent => ({ agent, id: `${agent}-native`, gateway: true })) }));
    else if (req.url?.startsWith('/api/sessions/manage?agent=')) {
      const agent = new URL(req.url, 'http://local').searchParams.get('agent')!;
      res.end(JSON.stringify({ agent, recording: true, sessions: [{ agent, id: `${agent}-native`, gateway: true, size: 100 }] }));
    } else if (req.url === '/api/sessions/search?agent=claude&q=alpha') res.end(JSON.stringify({ hits: [{ id: 'claude-native', role: 'user', kind: 'text', before: 'before ', match: 'alpha', after: ' after' }], searched: 1, total: 1 }));
    else if (req.url?.startsWith('/api/sessions/search?agent=')) res.end(JSON.stringify({ hits: [{ id: 'not-in-inventory', role: 'assistant', kind: 'text', match: 'discard this' }], searched: 1, total: 1 }));
    else if (req.url === '/api/sessions/transcript?agent=claude&id=claude-native') res.end(JSON.stringify({ source: 'gateway', cut: true, captured: 1, parts: [{ role: 'user', text: 'before alpha after' }, { role: 'assistant', text: 'original answer' }] }));
    else { res.writeHead(404); res.end(); }
  });
  try {
    const reader = new MagpieHistoryReader({ ...config(server.url), contextOwnerId: 'owner' });
    await assert.rejects(reader.search('other-owner', 'alpha'), { code: 'FORBIDDEN', status: 403 });
    const found = await reader.search('owner', 'alpha');
    assert.deepEqual(found.hits.map(hit => [hit.agent, hit.sessionId, hit.source, hit.excerpt]), [['claude', 'claude-native', 'gateway', 'before alpha after']]);
    assert.equal(found.searched, 3); assert.equal(found.total, 3); assert.match(found.notice, /lexical/);
    const read = await reader.read('owner', { agent: 'claude', sessionId: 'claude-native', query: 'alpha' });
    assert.deepEqual(read.parts.map(part => part.text), ['before alpha after']);
    assert.equal(read.agent, 'claude'); assert.equal(read.sessionId, 'claude-native'); assert.equal(read.cut, true);
    assert.match(read.notice, /cut/);
    assert.ok(requests.includes('/api/sessions/search?agent=claude&q=alpha'));
    assert.ok(requests.includes('/api/sessions/search?agent=codex&q=alpha'));
    assert.ok(requests.includes('/api/sessions/search?agent=pi&q=alpha'));
    assert.ok(requests.includes('/api/sessions/transcript?agent=claude&id=claude-native'));
    await assert.rejects(reader.read('owner', { agent: 'codex', sessionId: 'not-in-inventory' }), { code: 'history_not_found', status: 404 });
  } finally { await server.close(); }
});

test('history allows a native cookie port override for reverse proxies', async () => {
  const server = await serve((req, res) => {
    assert.equal(req.headers.cookie, 'magpie_web_12345=private-admin');
    assert.equal(req.url, '/api/sessions?limit=5000');
    res.end(JSON.stringify({ sessions: [] }));
  });
  try { assert.deepEqual(await new MagpieHistoryReader({ ...config(server.url), cookieName: 'magpie_web_12345' }).list(), { sessions: [], limit: 5000, possiblyTruncated: false }); }
  finally { await server.close(); }
});

test('history reports the raw upstream limit before filtering and caps oversized listings', async () => {
  let count = 4999;
  const server = await serve((_req, res) => res.end(JSON.stringify({ sessions: Array.from({ length: count }, (_, i) => ({ ...native, id: String(i), path: i === 0 ? '/.trash/one' : native.path })) })));
  try {
    const reader = new MagpieHistoryReader(config(server.url));
    let result = await reader.list();
    assert.equal(result.possiblyTruncated, false); assert.equal(result.sessions.length, 4998);
    count = 5000; result = await reader.list();
    assert.equal(result.possiblyTruncated, true); assert.equal(result.sessions.length, 4999);
    count = 5001; result = await reader.list();
    assert.equal(result.possiblyTruncated, true); assert.ok(result.sessions.length <= 5000); assert.equal(result.limit, 5000);
  } finally { await server.close(); }
});

test('history rejects malformed metadata and response shapes with secret-safe errors', async () => {
  let payload: unknown = {};
  const server = await serve((_req, res) => res.end(typeof payload === 'string' ? payload : JSON.stringify(payload)));
  try {
    const reader = new MagpieHistoryReader(config(server.url));
    for (payload of [{}, { sessions: null }, { sessions: {} }, { sessions: [{ ...session, id: 2 }] },
      { sessions: [{ ...session, agent: '' }] }, { sessions: [{ ...session, gateway: 'true' }] },
      { sessions: [{ ...session, title: { secret: 'private-admin' } }] }, { sessions: [{ ...session, last: 'yesterday' }] },
      { sessions: [{ ...session, path: 123 }] }, '{private-admin']) {
      await assert.rejects(reader.list(), error => {
        assert.ok(error instanceof Error); assert.match(error.message, /Magpie history/);
        assert.doesNotMatch(inspect(error), /private-admin|yesterday/);
        assert.deepEqual({ code: (error as { code?: string }).code, status: (error as { status?: number }).status }, invalid);
        return true;
      });
    }
  } finally { await server.close(); }
});

test('history validates manage metadata and never treats native file sizes as retained gateway text', async () => {
  let managed: unknown = { agent: 'pi', recording: true, sessions: [{ ...session, size: 4096 }, { ...native, size: 100000 }] };
  const server = await serve((req, res) => res.end(JSON.stringify(req.url?.startsWith('/api/sessions?') ? { sessions: [session, native] } : managed)));
  try {
    const reader = new MagpieHistoryReader(config(server.url));
    const result = await reader.list();
    assert.equal(result.sessions[0]?.recording, true); assert.equal(result.sessions[0]?.retainedTextBytes, 4096);
    assert.equal(result.sessions[1]?.retainedTextBytes, undefined);
    for (managed of [{ agent: 'different', recording: true, sessions: [] }, { agent: 'pi', recording: 'true', sessions: [] },
      { agent: 'pi', sessions: [] }, { agent: 'pi', recording: false, sessions: [{ ...session, size: -1 }] },
      { agent: 'pi', recording: false, sessions: [{ ...session, size: '20' }] },
      { agent: 'pi', recording: false, sessions: [{ ...session, size: Number.MAX_SAFE_INTEGER + 1 }] }]) {
      await assert.rejects(reader.list(), invalid);
    }
    managed = { agent: 'pi', recording: false, sessions: [] };
    const changed = await reader.list();
    assert.equal(changed.sessions[0]?.retainedTextBytes, undefined);
    assert.equal(changed.sessions[0]?.recording, false);
  } finally { await server.close(); }
});

test('history does not follow redirects or reflect upstream error bodies', async () => {
  let reached = 0;
  const target = await serve((_req, res) => { reached++; res.end(JSON.stringify({ sessions: [] })); });
  let status = 302;
  const server = await serve((_req, res) => { res.writeHead(status, { location: target.url }); res.end('private-admin secret transcript'); });
  try {
    for (status of [301, 302, 307, 308, 401, 403, 500]) {
      await assert.rejects(new MagpieHistoryReader(config(server.url)).list(), error => {
        assert.ok(error instanceof Error); assert.match(error.message, new RegExp(`HTTP ${status}`));
        assert.doesNotMatch(inspect(error), /private-admin|secret transcript/);
        assert.deepEqual({ code: (error as { code?: string }).code, status: (error as { status?: number }).status }, unavailable);
        return true;
      });
    }
    assert.equal(reached, 0);
  } finally { await server.close(); await target.close(); }
});

test('history bounds streamed response bodies to 8 MiB', async () => {
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    for (let i = 0; i < 9; i++) res.write(' '.repeat(1024 * 1024));
    res.end('{"sessions":[]}');
  });
  try { await assert.rejects(new MagpieHistoryReader(config(server.url)).list(), invalid); }
  finally { await server.close(); }
});

test('history normalizes transport failures without exposing request credentials', async () => {
  const server = await serve((_req, res) => res.destroy());
  try { await assert.rejects(new MagpieHistoryReader(config(server.url)).list(), unavailable); }
  finally { await server.close(); }
});

test('history aborts stalled response bodies within its 15 second budget', { timeout: 19000 }, async () => {
  const server = await serve((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"sessions":['); });
  try { await assert.rejects(new MagpieHistoryReader(config(server.url)).list(), unavailable); }
  finally { await server.close(); }
});

test('history rejects credential and endpoint injection before making a request', () => {
  for (const input of [
    { adminUrl: '', adminKey: 'private-admin' }, { adminUrl: 'http://localhost', adminKey: '' },
    { adminUrl: 'not a URL', adminKey: 'private-admin' }, { adminUrl: 'file:///tmp/private-admin', adminKey: 'private-admin' },
    { adminUrl: 'http://user:private-admin@localhost', adminKey: 'private-admin' },
    { adminUrl: 'http://localhost', adminKey: 'private-admin; other=credential' },
    { adminUrl: 'http://localhost', adminKey: 'private-admin\r\nX-Other: value' },
    { adminUrl: 'http://localhost', adminKey: 'private-admin', cookieName: 'magpie_web_80; other' },
    { adminUrl: 'http://localhost', adminKey: 'private-admin', cookieName: 'arbitrary_cookie' },
  ]) assert.throws(() => new MagpieHistoryReader(input), error => {
    assert.ok(error instanceof Error); assert.doesNotMatch(inspect(error), /private-admin/); return true;
  });
});

test('canonical history contracts preserve existing identity and reject extra adoption controls', () => {
  const input = { sourceId: 'source', projectId: 'project', threadId: 'thread', agent: 'pi', sessionId: 'existing:gateway-session' };
  assert.deepEqual(HistoryAdoptInputSchema.parse(input), input);
  for (const changed of [{ ...input, sessionId: '' }, { ...input, projectId: '' }, { ...input, agent: '' },
    { ...input, adminUrl: 'http://localhost' }, { ...input, cookieName: 'other' }, { ...input, gatewaySessionId: 'invented-id' }]) {
    assert.equal(HistoryAdoptInputSchema.safeParse(changed).success, false);
  }
  const metadata = { agent: 'pi', id: 'one', key: 'pi:one', source: 'gateway', retainedTextBytes: 0, recording: false };
  assert.deepEqual(HistorySessionSchema.parse(metadata), metadata);
  assert.equal(HistorySessionSchema.safeParse({ ...metadata, source: 'inferred' }).success, false);
  assert.equal(HistorySessionSchema.safeParse({ ...metadata, retainedTextBytes: -1 }).success, false);
  assert.equal(HistorySessionSchema.safeParse({ ...metadata, body: 'transcript' }).success, false);
  assert.equal(HistoryInventorySchema.safeParse({ sessions: [], limit: 200, possiblyTruncated: false }).success, false);
});
